package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"syscall"
)

// The socket speaks one JSON object per line each way (src/cli.ts). Requests carry "cmd";
// replies carry "type": result, error, message (from Mormo), log, ready or done.

// Msg is one line from Mormo.
type Msg struct {
	Type  string          `json:"type"`
	Data  json.RawMessage `json:"data,omitempty"`
	Error string          `json:"error,omitempty"`
	Text  string          `json:"text,omitempty"`
	Line  *LogLine        `json:"line,omitempty"`
}

// LogLine is a redacted log line, as the ops page shows it.
type LogLine struct {
	T      string      `json:"t"`
	TText  string      `json:"t_text"`
	Level  string      `json:"level"`
	Msg    string      `json:"msg"`
	Fields [][2]string `json:"fields"`
}

// Client is a connection to Mormo.
type Client struct {
	conn net.Conn
	sc   *bufio.Scanner
}

// Dial connects to the socket, turning the two common failures into what to do about them.
func Dial(path string) (*Client, error) {
	conn, err := net.Dial("unix", path)
	if err != nil {
		return nil, dialError(path, err)
	}
	sc := bufio.NewScanner(conn)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	return &Client{conn: conn, sc: sc}, nil
}

func dialError(path string, err error) error {
	switch {
	case errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EPERM):
		return fmt.Errorf("permission denied on %s: your user needs to be in the mormo-cli group.\n  sudo usermod -aG mormo-cli $USER, then log out and back in (see cli/README.md)", path)
	case errors.Is(err, syscall.ENOENT):
		return fmt.Errorf("%s doesn't exist: is Mormo running with the CLI socket set up? (systemctl status mormo; see cli/README.md)", path)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Errorf("nothing is listening on %s: Mormo isn't running, or is restarting (systemctl status mormo)", path)
	}
	return fmt.Errorf("can't connect to %s: %v", path, err)
}

// Send writes one request.
func (c *Client) Send(req map[string]any) error {
	b, err := json.Marshal(req)
	if err != nil {
		return err
	}
	_, err = c.conn.Write(append(b, '\n'))
	return err
}

// Next reads the next line. io.EOF when Mormo closed the connection.
func (c *Client) Next() (Msg, error) {
	if !c.sc.Scan() {
		if err := c.sc.Err(); err != nil {
			return Msg{}, err
		}
		return Msg{}, io.EOF
	}
	var m Msg
	if err := json.Unmarshal(c.sc.Bytes(), &m); err != nil {
		return Msg{}, fmt.Errorf("Mormo sent something unreadable: %v", err)
	}
	return m, nil
}

// Result sends a read request and waits for its result.
func (c *Client) Result(cmd string) (json.RawMessage, error) {
	if err := c.Send(map[string]any{"cmd": cmd}); err != nil {
		return nil, err
	}
	for {
		m, err := c.Next()
		if err != nil {
			return nil, lost(err)
		}
		switch m.Type {
		case "result":
			return m.Data, nil
		case "error":
			return nil, errors.New(m.Error)
		}
	}
}

func lost(err error) error {
	if errors.Is(err, io.EOF) {
		return errors.New("Mormo closed the connection (restarting?)")
	}
	return err
}

// Close ends the connection.
func (c *Client) Close() error { return c.conn.Close() }
