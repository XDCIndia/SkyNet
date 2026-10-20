// logship.go implements node log shipping (#700).
//
// The agent tails the XDC client's log file and ships newly appended lines
// in batches to the dashboard ingest endpoint (/api/v1/logs/ingest), where
// they land in skynet.node_logs (migration 126/182) for centralized
// fleet-wide log search. Tailing starts at the end of the file — only lines
// written after agent start are shipped, so enabling the shipper on a node
// with a large existing log never floods the dashboard.
//
// Delivery is best-effort but loss-tolerant: batches that cannot be
// delivered are spooled to disk (a dedicated spool under <spool-dir>/logs,
// sharing the heartbeat spool's caps) and replayed oldest-first once the
// endpoint recovers, with the original batch timestamps intact. Log
// rotation/truncation is detected (file shrank) and the tail resumes from
// the start of the new file.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// defaultLogBatchSize / maxLogLineLength bound the ingest payload size; the
// dashboard schema caps lines at 2000 chars and batches at 500 entries.
const (
	defaultLogBatchSize = 100
	maxLogLineLength    = 2000
)

// LogEntry is one shipped log line. Timestamp is the agent-side collection
// time (RFC3339); per-line timestamps are not parsed out of the log format.
type LogEntry struct {
	Timestamp string `json:"ts"`
	Level     string `json:"level"` // TRACE | DEBUG | INFO | WARN | ERROR
	Line      string `json:"line"`

	at time.Time // source timestamp, used for the resume cursor (not shipped)
}

// LogBatch is the payload POSTed to the dashboard log ingest endpoint. The
// top-level Timestamp doubles as the spool's expiry reference (#666).
type LogBatch struct {
	NodeID    string     `json:"node_id"`
	Timestamp string     `json:"timestamp"`
	Source    string     `json:"source,omitempty"`
	Entries   []LogEntry `json:"entries"`
}

// levelPattern matches geth/XDC-style uppercase severity tokens. Matching is
// deliberately case-sensitive: a case-insensitive match would false-positive
// on message text ("error handling", "info: ...").
var levelPattern = regexp.MustCompile(`(?:^|[\s\[|=])(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|CRIT|CRITICAL|FATAL)(?:[\s\]\[|=:]|$)`)

// parseLogLevel extracts the severity token from a log line and normalizes it
// to TRACE/DEBUG/INFO/WARN/ERROR. Lines without a recognizable token default
// to INFO — dashboards group untokenized noise under the neutral level.
func parseLogLevel(line string) string {
	m := levelPattern.FindStringSubmatch(line)
	if len(m) < 2 {
		return "INFO"
	}
	switch m[1] {
	case "WARNING":
		return "WARN"
	case "CRIT", "CRITICAL", "FATAL":
		return "ERROR"
	default:
		return m[1]
	}
}

// blockPerfSampler is set in main when log shipping is on; nil otherwise.
var blockPerfSampler *BlockPerfSampler

// LogShipper tails one log file and ships appended lines in batches.
// All mutable state is guarded by mu; Run is single-goroutine but tests poke
// the internals directly.
type LogShipper struct {
	nodeID    string
	filePath  string
	source    string // base name of the tailed file, sent with each batch
	batchSize int
	spool     *Spool // dedicated logs spool; nil disables buffering

	// Streaming sources (docker/journald, #1171). stream is nil for the file tailer.
	stream     streamFunc
	cursorPath string            // resume cursor file; "" disables persistence
	cursorKey  [2]string         // source, target the cursor belongs to
	sampler    *BlockPerfSampler // optional block-import parser (#1174)
	maxRate    int               // streamed lines accepted per second

	mu        sync.Mutex
	offset    int64      // byte offset of the next unread byte
	pending   []LogEntry // collected but not yet delivered
	lastAt    time.Time  // newest streamed line timestamp (reconnect point)
	rateSec   int64
	rateCount int
	dropped   int
}

const (
	maxPendingLines   = 5000 // pending buffer cap; oldest dropped beyond this
	defaultLogMaxRate = 500  // streamed lines per second
)

// NewStreamLogShipper returns a shipper fed by a streaming source (#1171).
func NewStreamLogShipper(nodeID, source string, stream streamFunc, spool *Spool, batchSize int) (*LogShipper, error) {
	if nodeID == "" {
		return nil, fmt.Errorf("node id is required")
	}
	if batchSize <= 0 || batchSize > 500 {
		batchSize = defaultLogBatchSize
	}
	return &LogShipper{nodeID: nodeID, source: source, batchSize: batchSize, spool: spool,
		stream: stream, maxRate: defaultLogMaxRate}, nil
}

// addLine redacts, samples block perf, bounds and buffers one line. Callers
// hold s.mu. Streamed lines are rate-limited; excess lines are dropped.
func (s *LogShipper) addLine(line string, at time.Time, now time.Time) {
	if s.stream != nil && s.maxRate > 0 {
		if sec := now.Unix(); sec != s.rateSec {
			s.rateSec, s.rateCount = sec, 0
		}
		if s.rateCount++; s.rateCount > s.maxRate {
			s.dropped++
			return
		}
	}
	s.sampler.Observe(line, now)
	line = redactLogLine(line)
	if len(line) > maxLogLineLength {
		line = line[:maxLogLineLength]
	}
	if len(s.pending) >= maxPendingLines {
		s.pending = s.pending[1:]
		s.dropped++
	}
	s.pending = append(s.pending, LogEntry{
		Timestamp: now.UTC().Format(time.RFC3339),
		Level:     parseLogLevel(line),
		Line:      line,
		at:        at,
	})
	if at.After(s.lastAt) {
		s.lastAt = at
	}
}

// NewLogShipper returns a shipper for filePath. The tail starts at the end
// of the file; a missing file is not an error (it may appear later).
func NewLogShipper(nodeID, filePath string, spool *Spool, batchSize int) (*LogShipper, error) {
	if nodeID == "" {
		return nil, fmt.Errorf("node id is required")
	}
	if filePath == "" {
		return nil, fmt.Errorf("log file path is required")
	}
	if batchSize <= 0 {
		batchSize = defaultLogBatchSize
	}
	var offset int64
	if fi, err := os.Stat(filePath); err == nil {
		offset = fi.Size()
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("stat log file: %w", err)
	}
	return &LogShipper{
		nodeID:    nodeID,
		filePath:  filePath,
		source:    filepath.Base(filePath),
		batchSize: batchSize,
		spool:     spool,
		offset:    offset,
	}, nil
}

// collectOnce appends newly written lines to the pending buffer. now is the
// collection timestamp stamped on every entry (injectable for tests).
func (s *LogShipper) collectOnce(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	f, err := os.Open(s.filePath)
	if os.IsNotExist(err) {
		return nil // file not created yet — nothing to do
	}
	if err != nil {
		return err
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if fi.Size() < s.offset {
		// Rotated or truncated: resume from the start of the new file.
		log.Printf("log file %s shrank (%d < %d) — resuming tail from start", s.filePath, fi.Size(), s.offset)
		s.offset = 0
	}
	if _, err := f.Seek(s.offset, io.SeekStart); err != nil {
		return err
	}

	r := bufio.NewReaderSize(f, 64*1024)
	consumed := s.offset
	for {
		chunk, err := r.ReadString('\n')
		if err == io.EOF {
			// Trailing partial line (no newline yet): leave the offset
			// alone so the completed line is read on the next poll.
			break
		}
		if err != nil {
			return err
		}
		consumed += int64(len(chunk))
		line := strings.TrimRight(chunk, "\r\n")
		if strings.TrimSpace(line) == "" {
			continue
		}
		s.addLine(line, now, now)
	}
	s.offset = consumed
	return nil
}

// pendingLen reports the number of buffered (not yet delivered) entries.
func (s *LogShipper) pendingLen() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.pending)
}

// shipOnce replays the spool and then delivers pending entries in batches of
// batchSize. On the first delivery failure the remaining entries stay pending
// and the failed batch is spooled for a later attempt.
func (s *LogShipper) shipOnce(post func(payload []byte) error) {
	if s.spool != nil {
		if err := s.spool.Flush(post); err != nil {
			log.Printf("WARN log spool replay incomplete: %v", err)
		}
	}

	for {
		s.mu.Lock()
		if len(s.pending) == 0 {
			s.mu.Unlock()
			return
		}
		n := s.batchSize
		if len(s.pending) < n {
			n = len(s.pending)
		}
		entries := append([]LogEntry(nil), s.pending[:n]...)
		s.mu.Unlock()

		body, err := json.Marshal(LogBatch{
			NodeID:    s.nodeID,
			Timestamp: time.Now().UTC().Format(time.RFC3339),
			Source:    s.source,
			Entries:   entries,
		})
		if err != nil {
			log.Printf("ERROR log batch marshal: %v", err)
			s.mu.Lock()
			s.pending = s.pending[n:]
			s.mu.Unlock()
			continue
		}

		if err := post(body); err != nil {
			log.Printf("ERROR log post: %v — buffering to spool", err)
			if s.spool != nil {
				s.spool.Enqueue(body)
			}
			// Drop the spooled batch from pending and stop; the spool
			// preserves it and ordering is kept because replay happens
			// before fresh batches on the next attempt.
			s.mu.Lock()
			s.pending = s.pending[n:]
			s.mu.Unlock()
			s.saveCursor(entries)
			return
		}

		s.mu.Lock()
		s.pending = s.pending[n:]
		s.mu.Unlock()
		s.saveCursor(entries)
	}
}

// saveCursor records the newest timestamp of a delivered (or spooled) batch so
// a restart resumes after it. No-op for the file tailer.
func (s *LogShipper) saveCursor(entries []LogEntry) {
	if s.stream == nil || s.cursorPath == "" {
		return
	}
	var max time.Time
	for _, e := range entries {
		if e.at.After(max) {
			max = e.at
		}
	}
	if max.IsZero() {
		return
	}
	if err := saveLogCursor(s.cursorPath, s.cursorKey[0], s.cursorKey[1], max); err != nil {
		log.Printf("WARN log cursor save failed: %v", err)
	}
}

// followStream runs the streaming source until stop closes, reconnecting with
// backoff. A missing socket/binary is a warning, never fatal (#1171).
func (s *LogShipper) followStream(stop <-chan struct{}, since time.Time) {
	backoff := 2 * time.Second
	for {
		started := time.Now()
		err := s.stream(stop, since, func(line string, at time.Time) {
			s.mu.Lock()
			s.addLine(line, at, time.Now())
			s.mu.Unlock()
		})
		select {
		case <-stop:
			return
		default:
		}
		log.Printf("WARN log source %s: %v — retrying in %s", s.source, err, backoff)
		if time.Since(started) > time.Minute {
			backoff = 2 * time.Second
		} else if backoff < time.Minute {
			backoff *= 2
		}
		select {
		case <-stop:
			return
		case <-time.After(backoff):
		}
		s.mu.Lock()
		if !s.lastAt.IsZero() {
			since = s.lastAt
		}
		s.mu.Unlock()
	}
}

// Run polls the log file every interval until stop is closed, shipping what
// it collects. Collection errors are logged and retried on the next tick —
// a missing/unreadable log file must never kill the agent.
func (s *LogShipper) Run(stop <-chan struct{}, interval time.Duration, post func(payload []byte) error) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	if s.stream != nil {
		var since time.Time
		if s.cursorPath != "" {
			since = loadLogCursor(s.cursorPath, s.cursorKey[0], s.cursorKey[1])
		}
		go s.followStream(stop, since)
	}
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if s.stream != nil {
				s.shipOnce(post)
				continue
			}
			if err := s.collectOnce(time.Now()); err != nil {
				log.Printf("WARN log collect failed: %v", err)
			}
			s.shipOnce(post)
		}
	}
}
