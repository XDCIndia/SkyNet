// logsource.go adds streaming log sources (#1171) to the log shipper: Docker
// container logs (Engine API over the unix socket, plain net/http, no new
// dependency) and journald units (journalctl child process). Both feed the
// same LogShipper batching, spool and replay as the file tailer. Sources are
// opt-in (--log-source docker|journald); the default stays "file".
package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Log source names accepted by --log-source.
const (
	LogSourceFile    = "file"
	LogSourceDocker  = "docker"
	LogSourceJournal = "journald"
)

// streamFunc follows a log source until stop closes or the source fails.
// since is the resume point (zero = start at "now", like the file tailer).
// emit is called once per line with the line's own timestamp when known.
type streamFunc func(stop <-chan struct{}, since time.Time, emit func(line string, at time.Time)) error

// ctxFromStop turns a stop channel into a cancellable context.
func ctxFromStop(stop <-chan struct{}) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		select {
		case <-stop:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

// readBoundedLine reads one line, keeping at most maxLogLineLength bytes and
// discarding the rest of an over-long line, so a hostile or runaway source
// cannot grow memory without bound.
func readBoundedLine(r *bufio.Reader) (string, error) {
	var out []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if room := maxLogLineLength - len(out); room > 0 {
			if len(chunk) > room {
				chunk = chunk[:room]
			}
			out = append(out, chunk...)
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		return strings.TrimRight(string(out), "\r\n"), err
	}
}

// dockerDemux strips the Docker multiplexed-stream framing (8-byte header:
// stream type, 3 zero bytes, big-endian length). A TTY container streams raw
// text with no framing; that is detected from the first byte and passed through.
type dockerDemux struct {
	br      *bufio.Reader
	started bool
	raw     bool
	remain  int
}

func (d *dockerDemux) Read(p []byte) (int, error) {
	if !d.started {
		d.started = true
		first, err := d.br.Peek(1)
		if err != nil {
			return 0, err
		}
		if first[0] > 2 {
			d.raw = true
		} else if h, err := d.br.Peek(8); err == nil && h[1] == 0 && h[2] == 0 && h[3] == 0 {
			d.raw = false
		} else {
			d.raw = true
		}
	}
	if d.raw {
		return d.br.Read(p)
	}
	for d.remain == 0 {
		var hdr [8]byte
		if _, err := io.ReadFull(d.br, hdr[:]); err != nil {
			return 0, err
		}
		n := binary.BigEndian.Uint32(hdr[4:])
		if n > 16<<20 {
			return 0, fmt.Errorf("docker log frame too large (%d bytes)", n)
		}
		d.remain = int(n)
	}
	if len(p) > d.remain {
		p = p[:d.remain]
	}
	n, err := d.br.Read(p)
	d.remain -= n
	return n, err
}

// dockerStream returns a streamFunc following container logs over socket.
func dockerStream(socket, container string) streamFunc {
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socket)
		},
	}}
	return func(stop <-chan struct{}, since time.Time, emit func(string, time.Time)) error {
		if since.IsZero() {
			since = time.Now()
		}
		q := url.Values{}
		q.Set("follow", "1")
		q.Set("stdout", "1")
		q.Set("stderr", "1")
		q.Set("timestamps", "1")
		q.Set("since", fmt.Sprintf("%d.%09d", since.Unix(), since.Nanosecond()))
		ctx, cancel := ctxFromStop(stop)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet,
			"http://docker/containers/"+url.PathEscape(container)+"/logs?"+q.Encode(), nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err != nil {
			return fmt.Errorf("docker logs: %w", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("docker logs: HTTP %d", resp.StatusCode)
		}
		br := bufio.NewReaderSize(&dockerDemux{br: bufio.NewReaderSize(resp.Body, 64*1024)}, 64*1024)
		for {
			line, err := readBoundedLine(br)
			if line != "" {
				at, msg := splitDockerTimestamp(line)
				if at.After(since) || at.IsZero() { // skip the boundary line re-sent on resume
					if at.IsZero() {
						at = time.Now()
					}
					emit(msg, at)
				}
			}
			if err != nil {
				if ctx.Err() != nil {
					return nil
				}
				if err == io.EOF {
					return fmt.Errorf("docker log stream ended")
				}
				return err
			}
		}
	}
}

// splitDockerTimestamp splits the RFC3339Nano prefix added by timestamps=1.
func splitDockerTimestamp(line string) (time.Time, string) {
	if i := strings.IndexByte(line, ' '); i > 0 {
		if t, err := time.Parse(time.RFC3339Nano, line[:i]); err == nil {
			return t, line[i+1:]
		}
	}
	return time.Time{}, line
}

// journaldStream returns a streamFunc following a systemd unit via journalctl.
// The child is killed when stop closes.
func journaldStream(unit string) streamFunc {
	return func(stop <-chan struct{}, since time.Time, emit func(string, time.Time)) error {
		bin, err := exec.LookPath("journalctl")
		if err != nil {
			return fmt.Errorf("journalctl not found: %w", err)
		}
		args := []string{"-u", unit, "-f", "-o", "cat", "--no-pager"}
		if since.IsZero() {
			args = append(args, "-n", "0")
		} else {
			args = append(args, "--since", since.UTC().Format("2006-01-02 15:04:05")+" UTC")
		}
		ctx, cancel := ctxFromStop(stop)
		defer cancel()
		cmd := exec.CommandContext(ctx, bin, args...)
		out, err := cmd.StdoutPipe()
		if err != nil {
			return err
		}
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("start journalctl: %w", err)
		}
		br := bufio.NewReaderSize(out, 64*1024)
		for {
			line, rerr := readBoundedLine(br)
			if line != "" {
				emit(line, time.Now())
			}
			if rerr != nil {
				_ = cmd.Wait()
				if ctx.Err() != nil {
					return nil
				}
				return fmt.Errorf("journalctl exited: %v", rerr)
			}
		}
	}
}

// --- redaction -----------------------------------------------------------

var (
	secretKV   = regexp.MustCompile(`(?i)\b(password|passwd|secret|token|api[_-]?key|private[_-]?key|node[_-]?key|authorization|bearer)(["']?\s*[=:]\s*["']?)[^\s"',;]+`)
	ipv4Re     = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)
	hexKeyRe   = regexp.MustCompile(`(?i)\b(?:0x)?[0-9a-f]{64}\b`)
	keyContext = regexp.MustCompile(`(?i)(priv|secret|seed|mnemonic)`)
)

// redactLogLine masks credentials, private-key material and IPv4 addresses
// before a line leaves the host. 64-hex strings (block/tx hashes) are kept
// unless the line mentions key material.
func redactLogLine(line string) string {
	line = secretKV.ReplaceAllString(line, "${1}${2}<redacted>")
	if keyContext.MatchString(line) {
		line = hexKeyRe.ReplaceAllString(line, "<redacted>")
	}
	return ipv4Re.ReplaceAllString(line, "<ip>")
}

// --- resume cursor (state.go owns persistence format) --------------------

// logCursor is the last shipped line timestamp for one source target.
type logCursor struct {
	Source string `json:"source"`
	Target string `json:"target"`
	Since  string `json:"since"`
}

func loadLogCursor(path, source, target string) time.Time {
	data, err := os.ReadFile(path)
	if err != nil {
		return time.Time{}
	}
	var c logCursor
	if json.Unmarshal(data, &c) != nil || c.Source != source || c.Target != target {
		return time.Time{}
	}
	t, _ := time.Parse(time.RFC3339Nano, c.Since)
	return t
}

func saveLogCursor(path, source, target string, t time.Time) error {
	data, err := json.Marshal(logCursor{source, target, t.UTC().Format(time.RFC3339Nano)})
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}
