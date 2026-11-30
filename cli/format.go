package main

import (
	"fmt"
	"strings"
	"time"
)

// Style decides colour. Off when NO_COLOR is set (any value) or stdout isn't a terminal.
type Style struct {
	Color bool
}

func (s Style) paint(code, text string) string {
	if !s.Color || text == "" {
		return text
	}
	return "\x1b[" + code + "m" + text + "\x1b[0m"
}

func (s Style) bold(t string) string { return s.paint("1", t) }
func (s Style) dim(t string) string  { return s.paint("2", t) }

// state colours a status word: good green, middling yellow, bad red.
func (s Style) state(word string) string {
	switch word {
	case "up", "ready", "shipped", "info":
		return s.paint("32", word)
	case "degraded", "building", "warn", "unknown":
		return s.paint("33", word)
	case "down", "failed", "error", "timed_out", "interrupted":
		return s.paint("31", word)
	}
	return word
}

// Dur is a span as "45s", "12m", "3h 5m" or "2d 4h".
func Dur(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	d := time.Duration(ms) * time.Millisecond
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	case d < 24*time.Hour:
		h := int(d.Hours())
		return fmt.Sprintf("%dh %dm", h, int(d.Minutes())-h*60)
	}
	days := int(d.Hours()) / 24
	return fmt.Sprintf("%dd %dh", days, int(d.Hours())-days*24)
}

// Times are never formatted here: Mormo sends each one already in the owner's format
// ("2026-11-30 17:53 UTC (09:53 San Diego, local)", the *_text fields), since the zone and the
// city are in its config, and this prints them as they come.

// Status is `mormo status` as the server sends it (statusView in src/cli.ts).
type Status struct {
	Now      int64   `json:"now"`
	UptimeMs *int64  `json:"uptime_ms"`
	Version  *string `json:"version"`
	Mode     *struct {
		Mode      string  `json:"mode"`
		Model     string  `json:"model"`
		Until     *int64  `json:"until"`
		UntilText *string `json:"until_text"`
	} `json:"mode"`
	Fleet struct {
		Up       int `json:"up"`
		Degraded int `json:"degraded"`
		Down     int `json:"down"`
		Unknown  int `json:"unknown"`
		NotUp    []struct {
			Target string `json:"target"`
			Status string `json:"status"`
		} `json:"not_up"`
	} `json:"fleet"`
	Builds struct {
		Running []struct {
			ID        string  `json:"id"`
			Title     string  `json:"title"`
			Stage     *string `json:"stage"`
			ElapsedMs *int64  `json:"elapsed_ms"`
		} `json:"running"`
		Recent []struct {
			ID     string `json:"id"`
			Title  string `json:"title"`
			Status string `json:"status"`
		} `json:"recent"`
	} `json:"builds"`
	PendingApprovals *int     `json:"pending_approvals"`
	SpendTodayUSD    *float64 `json:"spend_today_usd"`
}

const unknown = "unknown"

// FormatStatus is the plain-text status.
func FormatStatus(st Status, s Style) string {
	var b strings.Builder
	row := func(k, v string) { fmt.Fprintf(&b, "%-11s %s\n", k, v) }
	up := unknown
	if st.UptimeMs != nil {
		up = "up " + Dur(*st.UptimeMs)
	}
	row("Mormo", up)
	if st.Version != nil {
		row("Version", strings.TrimPrefix(*st.Version, "version "))
	} else {
		row("Version", unknown)
	}
	if st.Mode != nil {
		m := st.Mode.Mode + " (" + st.Mode.Model + ")"
		if st.Mode.UntilText != nil {
			m += ", until " + *st.Mode.UntilText
		}
		row("Mode", m)
	} else {
		row("Mode", unknown)
	}
	f := st.Fleet
	fleet := fmt.Sprintf("%d up", f.Up)
	for _, x := range []struct {
		n    int
		word string
	}{{f.Degraded, "degraded"}, {f.Down, "down"}, {f.Unknown, "unknown"}} {
		if x.n > 0 {
			fleet += fmt.Sprintf(", %d %s", x.n, s.state(x.word))
		}
	}
	if f.Up+f.Degraded+f.Down+f.Unknown == 0 {
		fleet = "no checks yet"
	}
	row("Fleet", fleet)
	for _, t := range f.NotUp {
		row("", fmt.Sprintf("%s: %s", t.Target, s.state(t.Status)))
	}
	if len(st.Builds.Running) == 0 {
		row("Building", "nothing")
	}
	for i, r := range st.Builds.Running {
		k := ""
		if i == 0 {
			k = "Building"
		}
		v := fmt.Sprintf("#%s %s", r.ID, r.Title)
		var meta []string
		if r.Stage != nil && *r.Stage != "" {
			meta = append(meta, *r.Stage)
		}
		if r.ElapsedMs != nil {
			meta = append(meta, Dur(*r.ElapsedMs))
		}
		if len(meta) > 0 {
			v += s.dim(" (" + strings.Join(meta, ", ") + ")")
		}
		row(k, v)
	}
	for i, r := range st.Builds.Recent {
		k := ""
		if i == 0 {
			k = "Recent"
		}
		row(k, fmt.Sprintf("#%s %s %s", r.ID, s.state(r.Status), r.Title))
	}
	if st.PendingApprovals != nil {
		row("Approvals", fmt.Sprintf("%d pending", *st.PendingApprovals))
	} else {
		row("Approvals", unknown)
	}
	if st.SpendTodayUSD != nil {
		row("Spend", fmt.Sprintf("$%.2f today", *st.SpendTodayUSD))
	} else {
		row("Spend", unknown)
	}
	return b.String()
}

// Approval is one pending item (approvalsView in src/cli.ts). There's no code field: the
// server never sends one.
type Approval struct {
	Batch       int    `json:"batch"`
	Item        int    `json:"item"`
	Of          int    `json:"of"`
	Type        string `json:"type"`
	Summary     string `json:"summary"`
	ExpiresAt   int64  `json:"expires_at"`
	ExpiresText string `json:"expires_text"`
}

// FormatApprovals groups items by batch, each batch with its expiry.
func FormatApprovals(list []Approval, s Style) string {
	if len(list) == 0 {
		return "Nothing is waiting for approval.\n"
	}
	var b strings.Builder
	last := -1
	for _, a := range list {
		if a.Batch != last {
			if last != -1 {
				b.WriteString("\n")
			}
			items := "1 item"
			if a.Of != 1 {
				items = fmt.Sprintf("%d items", a.Of)
			}
			fmt.Fprintf(&b, "%s, %s, expires %s\n", s.bold(fmt.Sprintf("Batch %d", a.Batch)), items, a.ExpiresText)
			last = a.Batch
		}
		fmt.Fprintf(&b, "  %d. %s %s\n", a.Item, s.dim("["+a.Type+"]"), a.Summary)
	}
	b.WriteString("\nApprove with the code from the message on your phone: mormo approve <code>\n")
	return b.String()
}

// Task is one standing task, as the ops page lists it.
type Task struct {
	ID          int     `json:"id"`
	Kind        string  `json:"kind"`
	Title       string  `json:"title"`
	NextRun     *int64  `json:"next_run"`
	NextRunText *string `json:"next_run_text"`
	LastRun     *int64  `json:"last_run"`
	LastRunText *string `json:"last_run_text"`
	Result      string  `json:"result"`
}

// FormatTasks lists tasks, next run first.
func FormatTasks(list []Task, s Style) string {
	if len(list) == 0 {
		return "No standing tasks.\n"
	}
	var b strings.Builder
	for _, t := range list {
		next := "not scheduled"
		if t.NextRunText != nil {
			next = "next " + *t.NextRunText
		}
		fmt.Fprintf(&b, "%3d  %s %s\n     %s\n", t.ID, t.Title, s.dim("("+t.Kind+")"), s.dim(next+"; "+t.Result))
	}
	return b.String()
}

// Reminder is one pending reminder.
type Reminder struct {
	ID      int     `json:"id"`
	Text    string  `json:"text"`
	DueAt   int64   `json:"due_at"`
	DueText string  `json:"due_text"`
	Repeat  *string `json:"repeat"`
}

// FormatReminders lists reminders, soonest first.
func FormatReminders(list []Reminder, s Style) string {
	if len(list) == 0 {
		return "No pending reminders.\n"
	}
	var b strings.Builder
	for _, r := range list {
		rep := ""
		if r.Repeat != nil && *r.Repeat != "" {
			rep = s.dim(" (repeats " + *r.Repeat + ")")
		}
		fmt.Fprintf(&b, "%3d  %s  %s%s\n", r.ID, r.DueText, r.Text, rep)
	}
	return b.String()
}

// FormatLog is one log line: time, level, event, then its fields as k=v.
func FormatLog(l LogLine, s Style) string {
	t := l.TText
	if t == "" {
		t = l.T
	}
	// Padded after colouring, so the colour codes don't count toward the width.
	level := s.state(l.Level) + strings.Repeat(" ", max(0, 5-len(l.Level)))
	parts := []string{s.dim(t), level, l.Msg}
	for _, f := range l.Fields {
		parts = append(parts, s.dim(f[0]+"=")+f[1])
	}
	return strings.Join(parts, " ")
}

// FormatMessage is a message from Mormo in the chat, continuation lines indented under it.
func FormatMessage(text string, s Style) string {
	return s.bold("mormo ›") + " " + strings.ReplaceAll(strings.TrimRight(text, "\n"), "\n", "\n        ")
}
