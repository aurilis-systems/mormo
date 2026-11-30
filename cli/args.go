package main

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// DefaultSocket is where Mormo listens (the [cli] socket setting); MORMO_SOCKET or --socket
// override it.
const DefaultSocket = "/run/mormo/cli.sock"

// The approval code alphabet, as Mormo makes them (src/agent/actions.ts): no 0/O, 1/I/L and so on.
const codeAlphabet = "ACDEFHJKMNPRTVWXY3479"

// Command is one parsed invocation.
type Command struct {
	Name    string // chat, status, approvals, approve, deny, tasks, reminders, logs, help
	JSON    bool
	Socket  string
	Message string // chat: a one-shot message; empty starts the REPL
	Code    string // approve, deny: the code as the owner typed it, upper-cased
	Pick    string // approve: "except 2 3" or "only 1"
	Follow  bool   // logs -f
	Lines   int    // logs -n
	Level   string // logs --level
}

var readCommands = map[string]bool{"status": true, "approvals": true, "tasks": true, "reminders": true, "logs": true}

const Usage = `usage: mormo <command> [flags]

  chat [message]                 talk to Mormo; with a message, send it and print the reply
  status                         uptime, version, mode, fleet, builds, approvals, today's spend
  approvals                      pending approvals (batch, items, expiry; codes stay on your phone)
  approve <code> [except N… | only N…]
                                 approve with the code from the message on your phone
  deny <code>                    decline with that code
  tasks                          standing tasks
  reminders                      pending reminders
  logs [-f] [-n N] [--level L]   Mormo's redacted log (L: debug, info, warn, error)

flags:
  --json                         machine-readable output (read commands only)
  --socket PATH                  Mormo's socket (default $MORMO_SOCKET or ` + DefaultSocket + `)
`

// ErrUsage marks a mistake in the command line (exit status 2).
var ErrUsage = errors.New("usage")

func usageErr(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrUsage, fmt.Sprintf(format, a...))
}

// ValidCode reports whether s is shaped like an approval code (any case).
func ValidCode(s string) bool {
	if len(s) != 4 {
		return false
	}
	for _, r := range strings.ToUpper(s) {
		if !strings.ContainsRune(codeAlphabet, r) {
			return false
		}
	}
	return true
}

// Parse reads the arguments after the program name. env looks up MORMO_SOCKET.
func Parse(args []string, env func(string) string) (Command, error) {
	c := Command{Socket: DefaultSocket, Lines: 50, Level: "info"}
	if s := env("MORMO_SOCKET"); s != "" {
		c.Socket = s
	}
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		value := func() (string, error) {
			if k, v, ok := strings.Cut(a, "="); ok && strings.HasPrefix(k, "--") {
				return v, nil
			}
			if i+1 >= len(args) {
				return "", usageErr("%s needs a value", a)
			}
			i++
			return args[i], nil
		}
		name, _, _ := strings.Cut(a, "=")
		switch {
		case a == "--":
			rest = append(rest, args[i+1:]...)
			i = len(args)
		case a == "--json":
			c.JSON = true
		case a == "-h" || a == "--help":
			return Command{Name: "help"}, nil
		case name == "--socket":
			v, err := value()
			if err != nil {
				return c, err
			}
			c.Socket = v
		case a == "-f" || a == "--follow":
			c.Follow = true
		case name == "-n" || name == "--lines" || (strings.HasPrefix(a, "-n") && len(a) > 2 && a[2] >= '0' && a[2] <= '9'):
			var v string
			if strings.HasPrefix(a, "-n") && len(a) > 2 && name != "--lines" {
				v = strings.TrimPrefix(a[2:], "=")
			} else {
				var err error
				if v, err = value(); err != nil {
					return c, err
				}
			}
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 || n > 500 {
				return c, usageErr("-n wants a number from 1 to 500")
			}
			c.Lines = n
		case name == "--level":
			v, err := value()
			if err != nil {
				return c, err
			}
			switch v {
			case "debug", "info", "warn", "error":
				c.Level = v
			default:
				return c, usageErr("--level is one of debug, info, warn, error")
			}
		case strings.HasPrefix(a, "-") && len(a) > 1 && !(len(rest) > 0 && rest[0] == "chat"):
			return c, usageErr("unknown flag %s", a)
		default:
			rest = append(rest, a)
		}
	}
	if len(rest) == 0 {
		return Command{Name: "help"}, nil
	}
	c.Name, rest = rest[0], rest[1:]
	if c.JSON && !readCommands[c.Name] {
		return c, usageErr("--json is for status, approvals, tasks, reminders and logs")
	}
	if (c.Follow || c.Lines != 50 || c.Level != "info") && c.Name != "logs" {
		return c, usageErr("-f, -n and --level are for logs")
	}
	switch c.Name {
	case "help":
	case "chat":
		c.Message = strings.TrimSpace(strings.Join(rest, " "))
	case "status", "approvals", "tasks", "reminders", "logs":
		if len(rest) > 0 {
			return c, usageErr("%s takes no arguments", c.Name)
		}
	case "approve":
		if len(rest) == 0 {
			return c, usageErr("approve needs the code from the message on your phone")
		}
		if !ValidCode(rest[0]) {
			return c, usageErr("%q isn't an approval code (four letters and digits)", rest[0])
		}
		c.Code = strings.ToUpper(rest[0])
		pick, err := parsePick(rest[1:])
		if err != nil {
			return c, err
		}
		c.Pick = pick
	case "deny":
		if len(rest) != 1 {
			return c, usageErr("deny needs exactly one code")
		}
		if !ValidCode(rest[0]) {
			return c, usageErr("%q isn't an approval code (four letters and digits)", rest[0])
		}
		c.Code = strings.ToUpper(rest[0])
	default:
		return c, usageErr("unknown command %q", c.Name)
	}
	return c, nil
}

// parsePick reads "except 2 3", "only 1,2" or nothing, into the words Mormo's reply parser reads.
func parsePick(args []string) (string, error) {
	if len(args) == 0 {
		return "", nil
	}
	kw := strings.ToLower(args[0])
	if kw != "except" && kw != "only" {
		return "", usageErr("after the code, use \"except N…\" or \"only N…\"")
	}
	var nums []string
	for _, a := range args[1:] {
		for _, f := range strings.FieldsFunc(a, func(r rune) bool { return r == ',' || r == ' ' }) {
			n, err := strconv.Atoi(f)
			if err != nil || n < 1 {
				return "", usageErr("%q isn't an item number", f)
			}
			nums = append(nums, strconv.Itoa(n))
		}
	}
	if len(nums) == 0 {
		return "", usageErr("%s needs item numbers", kw)
	}
	return kw + " " + strings.Join(nums, " "), nil
}
