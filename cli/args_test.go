package main

import (
	"errors"
	"strings"
	"testing"
)

func noEnv(string) string { return "" }

func TestParseCommands(t *testing.T) {
	cases := []struct {
		args []string
		want Command
	}{
		{nil, Command{Name: "help"}},
		{[]string{"--help"}, Command{Name: "help"}},
		{[]string{"status"}, Command{Name: "status", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"status", "--json"}, Command{Name: "status", JSON: true, Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"--json", "approvals"}, Command{Name: "approvals", JSON: true, Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"chat"}, Command{Name: "chat", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"chat", "what's on", "tomorrow?"}, Command{Name: "chat", Message: "what's on tomorrow?", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"chat", "--", "-5 outside?"}, Command{Name: "chat", Message: "-5 outside?", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"approve", "k7ra"}, Command{Name: "approve", Code: "K7RA", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"approve", "K7RA", "except", "2", "3"}, Command{Name: "approve", Code: "K7RA", Pick: "except 2 3", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"approve", "K7RA", "only", "1,2"}, Command{Name: "approve", Code: "K7RA", Pick: "only 1 2", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"deny", "tx4m"}, Command{Name: "deny", Code: "TX4M", Socket: DefaultSocket, Lines: 50, Level: "info"}},
		{[]string{"logs", "-f", "-n", "20"}, Command{Name: "logs", Follow: true, Lines: 20, Socket: DefaultSocket, Level: "info"}},
		{[]string{"logs", "-n5", "--level=warn"}, Command{Name: "logs", Lines: 5, Level: "warn", Socket: DefaultSocket}},
		{[]string{"logs", "--lines", "7", "--json"}, Command{Name: "logs", Lines: 7, JSON: true, Level: "info", Socket: DefaultSocket}},
		{[]string{"--socket", "/tmp/m.sock", "tasks"}, Command{Name: "tasks", Socket: "/tmp/m.sock", Lines: 50, Level: "info"}},
		{[]string{"reminders", "--socket=/tmp/m.sock"}, Command{Name: "reminders", Socket: "/tmp/m.sock", Lines: 50, Level: "info"}},
	}
	for _, c := range cases {
		got, err := Parse(c.args, noEnv)
		if err != nil {
			t.Errorf("Parse(%q): %v", c.args, err)
			continue
		}
		if got != c.want {
			t.Errorf("Parse(%q) = %+v, want %+v", c.args, got, c.want)
		}
	}
}

func TestParseSocketFromEnv(t *testing.T) {
	env := func(k string) string {
		if k == "MORMO_SOCKET" {
			return "/run/other.sock"
		}
		return ""
	}
	got, err := Parse([]string{"status"}, env)
	if err != nil || got.Socket != "/run/other.sock" {
		t.Fatalf("got %+v, %v", got, err)
	}
	// The flag wins over the environment.
	got, _ = Parse([]string{"--socket", "/x.sock", "status"}, env)
	if got.Socket != "/x.sock" {
		t.Fatalf("got %q", got.Socket)
	}
}

func TestParseErrors(t *testing.T) {
	cases := map[string][]string{
		"unknown command":              {"frobnicate"},
		"unknown flag":                 {"status", "--verbose"},
		"--json is for":                {"chat", "--json"},
		"--json is for status":         {"approve", "K7RA", "--json"},
		"needs the code":               {"approve"},
		"isn't an approval code":       {"approve", "yes"},
		"isn't an approval code (four": {"approve", "K7R0"},
		"except":                       {"approve", "K7RA", "and", "send", "money"},
		"needs item numbers":           {"approve", "K7RA", "except"},
		"isn't an item number":         {"approve", "K7RA", "only", "0"},
		"exactly one code":             {"deny"},
		"takes no arguments":           {"status", "now"},
		"for logs":                     {"status", "-f"},
		"from 1 to 500":                {"logs", "-n", "0"},
		"--level is one of":            {"logs", "--level", "trace"},
		"needs a value":                {"logs", "-n"},
	}
	for want, args := range cases {
		_, err := Parse(args, noEnv)
		if err == nil {
			t.Errorf("Parse(%q): no error, want %q", args, want)
			continue
		}
		if !errors.Is(err, ErrUsage) || !strings.Contains(err.Error(), want) {
			t.Errorf("Parse(%q) = %v, want a usage error with %q", args, err, want)
		}
	}
}

func TestValidCode(t *testing.T) {
	for _, s := range []string{"K7RA", "k7ra", "TX4M", "3479"} {
		if !ValidCode(s) {
			t.Errorf("ValidCode(%q) = false", s)
		}
	}
	// 0, O, 1, I, L, 2, Z, 5, S, 6, G, 8 and B are never in a code; nor is anything not four long.
	for _, s := range []string{"K7R0", "KOLA", "K7R", "K7RAA", "", "K7R;"} {
		if ValidCode(s) {
			t.Errorf("ValidCode(%q) = true", s)
		}
	}
}
