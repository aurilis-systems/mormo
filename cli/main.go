// Command mormo is the owner's command-line client for Mormo, on its host. It talks to the
// running Mormo over a local unix socket (src/cli.ts) and is just another owner channel: chat
// goes through the same handler as Signal, and approvals need the code from the owner's phone.
// It never sees or stores a code, a secret or a key.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
)

func main() {
	os.Exit(run(os.Args[1:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
}

// isTerminal is true for a character device (a tty), without pulling in x/term.
func isTerminal(f *os.File) bool {
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

func run(args []string, env func(string) string, stdin io.Reader, stdout, stderr *os.File) int {
	cmd, err := Parse(args, env)
	if err != nil {
		fmt.Fprintf(stderr, "mormo: %s\n\n%s", strings.TrimPrefix(err.Error(), "usage: "), Usage)
		return 2
	}
	if cmd.Name == "help" {
		fmt.Fprint(stdout, Usage)
		return 0
	}
	// https://no-color.org: present and not empty disables colour.
	style := Style{Color: env("NO_COLOR") == "" && env("TERM") != "dumb" && isTerminal(stdout)}
	c, err := Dial(cmd.Socket)
	if err != nil {
		fmt.Fprintf(stderr, "mormo: %v\n", err)
		return 1
	}
	defer c.Close()
	if err := dispatch(c, cmd, style, stdin, stdout); err != nil {
		fmt.Fprintf(stderr, "mormo: %v\n", err)
		return 1
	}
	return 0
}

func dispatch(c *Client, cmd Command, style Style, stdin io.Reader, out io.Writer) error {
	switch cmd.Name {
	case "status":
		return read(c, cmd, out, func(st Status) string { return FormatStatus(st, style) })
	case "approvals":
		return read(c, cmd, out, func(l []Approval) string { return FormatApprovals(l, style) })
	case "tasks":
		return read(c, cmd, out, func(l []Task) string { return FormatTasks(l, style) })
	case "reminders":
		return read(c, cmd, out, func(l []Reminder) string { return FormatReminders(l, style) })
	case "logs":
		return logs(c, cmd, style, out)
	case "approve":
		req := map[string]any{"cmd": "approve", "code": cmd.Code}
		if cmd.Pick != "" {
			req["pick"] = cmd.Pick
		}
		return oneShot(c, req, style, out)
	case "deny":
		return oneShot(c, map[string]any{"cmd": "deny", "code": cmd.Code}, style, out)
	case "chat":
		if cmd.Message != "" {
			return oneShot(c, map[string]any{"cmd": "say", "text": cmd.Message}, style, out)
		}
		return repl(c, style, stdin, out)
	}
	return fmt.Errorf("unknown command %q", cmd.Name)
}

// read fetches one read command's result and prints it as text, or as JSON with --json.
func read[T any](c *Client, cmd Command, out io.Writer, format func(T) string) error {
	data, err := c.Result(cmd.Name)
	if err != nil {
		return err
	}
	if cmd.JSON {
		_, err = fmt.Fprintln(out, string(data))
		return err
	}
	var v T
	if err := json.Unmarshal(data, &v); err != nil {
		return fmt.Errorf("Mormo's answer didn't parse: %v", err)
	}
	_, err = fmt.Fprint(out, format(v))
	return err
}

func logs(c *Client, cmd Command, style Style, out io.Writer) error {
	if err := c.Send(map[string]any{"cmd": "logs", "n": cmd.Lines, "follow": cmd.Follow, "level": cmd.Level}); err != nil {
		return err
	}
	enc := json.NewEncoder(out)
	for {
		m, err := c.Next()
		if err != nil {
			return lost(err)
		}
		switch m.Type {
		case "log":
			if m.Line == nil {
				continue
			}
			if cmd.JSON {
				_ = enc.Encode(m.Line)
			} else {
				fmt.Fprintln(out, FormatLog(*m.Line, style))
			}
		case "error":
			return errors.New(m.Error)
		case "done":
			return nil
		}
	}
}

// oneShot sends one message (a chat line, an approve or a deny) and prints what Mormo says
// until it has answered.
func oneShot(c *Client, req map[string]any, style Style, out io.Writer) error {
	if err := c.Send(req); err != nil {
		return err
	}
	for {
		m, err := c.Next()
		if err != nil {
			return lost(err)
		}
		switch m.Type {
		case "message":
			fmt.Fprintln(out, FormatMessage(m.Text, style))
		case "error":
			return errors.New(m.Error)
		case "done":
			return nil
		}
	}
}

// repl is `mormo chat`: a line at a time, with whatever Mormo sends meanwhile (events,
// approvals, alerts) printed as it arrives.
func repl(c *Client, style Style, stdin io.Reader, out io.Writer) error {
	if err := c.Send(map[string]any{"cmd": "chat"}); err != nil {
		return err
	}
	var mu sync.Mutex
	prompt := style.bold("you ›") + " "
	waiting := false
	done := make(chan error, 1)
	closed := make(chan error, 1)
	go func() {
		for {
			m, err := c.Next()
			if err != nil {
				closed <- lost(err)
				return
			}
			mu.Lock()
			switch m.Type {
			case "ready":
				fmt.Fprintln(out, style.dim("Talking to Mormo. Approvals need the code from your phone. Ctrl-D or /quit to leave."))
				fmt.Fprint(out, prompt)
			case "message":
				// Arriving at the prompt: clear it (or, without terminal codes, start a new
				// line), print the message, then put the prompt back.
				if !waiting && style.Color {
					fmt.Fprint(out, "\r\x1b[K")
				} else if !waiting {
					fmt.Fprintln(out)
				}
				fmt.Fprintln(out, FormatMessage(m.Text, style))
				if !waiting {
					fmt.Fprint(out, prompt)
				}
			case "error":
				fmt.Fprintln(out, "mormo: "+m.Error)
				if waiting {
					done <- nil
				}
			case "done":
				if waiting {
					done <- nil
				}
			}
			mu.Unlock()
		}
	}()
	lines := make(chan string)
	go func() {
		sc := bufio.NewScanner(stdin)
		sc.Buffer(make([]byte, 64*1024), 64*1024)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()
	for {
		select {
		case err := <-closed:
			return err
		case line, ok := <-lines:
			if !ok {
				fmt.Fprintln(out)
				return nil
			}
			text := strings.TrimSpace(line)
			if text == "/quit" || text == "/exit" {
				return nil
			}
			mu.Lock()
			if text == "" {
				fmt.Fprint(out, prompt)
				mu.Unlock()
				continue
			}
			waiting = true
			mu.Unlock()
			if err := c.Send(map[string]any{"cmd": "say", "text": text}); err != nil {
				return err
			}
			select {
			case <-done:
			case err := <-closed:
				return err
			}
			mu.Lock()
			waiting = false
			fmt.Fprint(out, prompt)
			mu.Unlock()
		}
	}
}
