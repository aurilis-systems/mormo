package main

import (
	"encoding/json"
	"strings"
	"testing"
)

var plain = Style{}

// 2026-11-30 16:00 UTC, as Mormo sends it beside the raw ms (formatTime in src/time.ts).
const at = int64(1796054400000)
const atText = "2026-11-30 16:00 UTC (08:00 San Diego, local)"

func TestDur(t *testing.T) {
	for ms, want := range map[int64]string{-5: "0s", 45_000: "45s", 12 * 60_000: "12m", 3*3600_000 + 5*60_000: "3h 5m", 2*86400_000 + 4*3600_000: "2d 4h"} {
		if got := Dur(ms); got != want {
			t.Errorf("Dur(%d) = %q, want %q", ms, got, want)
		}
	}
}

func TestFormatStatus(t *testing.T) {
	var st Status
	raw := `{"now":1,"uptime_ms":90000000,"version":"version 0.1.0, last shipped self-edit #107","mode":{"mode":"travel","model":"claude-sonnet-5-5","until":` + jsonInt(at) + `,"until_text":"` + atText + `"},
	  "fleet":{"up":5,"degraded":1,"down":0,"unknown":0,"not_up":[{"target":"erigon","status":"degraded"}]},
	  "builds":{"running":[{"id":"108","title":"CLI","stage":"tests","elapsed_ms":300000}],"recent":[{"id":"107","title":"Chat app","status":"shipped"}]},
	  "pending_approvals":2,"spend_today_usd":3.5}`
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		t.Fatal(err)
	}
	got := FormatStatus(st, plain)
	for _, want := range []string{
		"Mormo       up 1d 1h",
		"Version     0.1.0, last shipped self-edit #107",
		"Mode        travel (claude-sonnet-5-5), until " + atText,
		"Fleet       5 up, 1 degraded",
		"erigon: degraded",
		"Building    #108 CLI (tests, 5m)",
		"Recent      #107 shipped Chat app",
		"Approvals   2 pending",
		"Spend       $3.50 today",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("status lacks %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "\x1b[") {
		t.Errorf("colour codes without colour:\n%q", got)
	}
}

func TestFormatStatusUnknowns(t *testing.T) {
	got := FormatStatus(Status{}, plain)
	for _, want := range []string{"Mormo       unknown", "Mode        unknown", "Fleet       no checks yet", "Building    nothing", "Approvals   unknown"} {
		if !strings.Contains(got, want) {
			t.Errorf("status lacks %q:\n%s", want, got)
		}
	}
}

func TestFormatApprovals(t *testing.T) {
	list := []Approval{
		{Batch: 12, Item: 1, Of: 2, Type: "mail_send", Summary: "Send the invoice to Alice", ExpiresAt: at, ExpiresText: atText},
		{Batch: 12, Item: 2, Of: 2, Type: "calendar_create", Summary: "Add dinner Friday 19:00", ExpiresAt: at, ExpiresText: atText},
		{Batch: 13, Item: 1, Of: 1, Type: "code_ship", Summary: "Ship #108", ExpiresAt: at + 600_000, ExpiresText: "2026-11-30 16:10 UTC (08:10 San Diego, local)"},
	}
	got := FormatApprovals(list, plain)
	for _, want := range []string{
		"Batch 12, 2 items, expires " + atText,
		"  1. [mail_send] Send the invoice to Alice",
		"  2. [calendar_create] Add dinner Friday 19:00",
		"Batch 13, 1 item, expires 2026-11-30 16:10 UTC (08:10 San Diego, local)",
		"mormo approve <code>",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("approvals lack %q:\n%s", want, got)
		}
	}
	if FormatApprovals(nil, plain) != "Nothing is waiting for approval.\n" {
		t.Error("empty list")
	}
}

func TestFormatTasksAndReminders(t *testing.T) {
	next, nextText := at, atText
	got := FormatTasks([]Task{{ID: 3, Kind: "agent", Title: "Watch prices", NextRun: &next, NextRunText: &nextText, Result: "nothing to report"}}, plain)
	if want := "  3  Watch prices (agent)\n     next " + atText + "; nothing to report\n"; got != want {
		t.Errorf("tasks = %q, want %q", got, want)
	}
	rep := "daily"
	got = FormatReminders([]Reminder{{ID: 9, Text: "call the bank", DueAt: at, DueText: atText, Repeat: &rep}}, plain)
	if want := "  9  " + atText + "  call the bank (repeats daily)\n"; got != want {
		t.Errorf("reminders = %q, want %q", got, want)
	}
	if FormatTasks(nil, plain) != "No standing tasks.\n" || FormatReminders(nil, plain) != "No pending reminders.\n" {
		t.Error("empty lists")
	}
}

func TestFormatLog(t *testing.T) {
	l := LogLine{T: "2026-11-30T16:00:05.123Z", TText: atText, Level: "warn", Msg: "fleet: check failed", Fields: [][2]string{{"target", "erigon"}, {"error", "[redacted]"}}}
	if got, want := FormatLog(l, plain), atText+" warn  fleet: check failed target=erigon error=[redacted]"; got != want {
		t.Errorf("FormatLog = %q, want %q", got, want)
	}
	// With colour the level is still padded to the same width outside its colour codes.
	c := FormatLog(l, Style{Color: true})
	if !strings.Contains(c, "\x1b[33mwarn\x1b[0m ") {
		t.Errorf("coloured = %q", c)
	}
}

func TestFormatMessage(t *testing.T) {
	if got, want := FormatMessage("Done.\nTwo lines.\n", plain), "mormo › Done.\n        Two lines."; got != want {
		t.Errorf("FormatMessage = %q, want %q", got, want)
	}
}

func jsonInt(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
