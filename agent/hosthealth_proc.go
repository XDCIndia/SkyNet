package main

// /proc parsers for host saturation, filesystem and network health.
// Every reader returns nil when its source is missing or malformed.

import (
	"bufio"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/shirou/gopsutil/v3/disk"
)

func fptr(v float64) *float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	v = math.Round(v*100) / 100
	return &v
}

func pct(num, den float64) *float64 {
	if den <= 0 || num < 0 {
		return nil
	}
	v := num / den * 100
	if v > 100 {
		v = 100
	}
	return fptr(v)
}

func readFile(p string) (string, bool) {
	b, err := os.ReadFile(p)
	if err != nil {
		return "", false
	}
	return string(b), true
}

func readUint(p string) (uint64, bool) {
	s, ok := readFile(p)
	if !ok {
		return 0, false
	}
	v, err := strconv.ParseUint(strings.TrimSpace(s), 10, 64)
	return v, err == nil
}

// ── boot / uptime ────────────────────────────────────────────────────────────

func readBootTime(proc string) *int64 {
	f, err := os.Open(join(proc, "stat"))
	if err != nil {
		return nil
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if rest, ok := strings.CutPrefix(sc.Text(), "btime "); ok {
			if v, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64); err == nil && v > 0 {
				return &v
			}
		}
	}
	return nil
}

func readUptime(proc string) *float64 {
	s, ok := readFile(join(proc, "uptime"))
	if !ok {
		return nil
	}
	f := strings.Fields(s)
	if len(f) == 0 {
		return nil
	}
	v, err := strconv.ParseFloat(f[0], 64)
	if err != nil {
		return nil
	}
	return fptr(v)
}

// ── saturation ───────────────────────────────────────────────────────────────

// readPSI returns the "some avg10" pressure percent; nil without PSI support.
func readPSI(proc, res string) *float64 {
	s, ok := readFile(join(proc, "pressure", res))
	if !ok {
		return nil
	}
	for _, line := range strings.Split(s, "\n") {
		if !strings.HasPrefix(line, "some ") {
			continue
		}
		for _, kv := range strings.Fields(line) {
			if v, ok := strings.CutPrefix(kv, "avg10="); ok {
				if f, err := strconv.ParseFloat(v, 64); err == nil {
					return fptr(f)
				}
			}
		}
	}
	return nil
}

func readLoad(proc string) (l1, l5 *float64) {
	s, ok := readFile(join(proc, "loadavg"))
	if !ok {
		return nil, nil
	}
	f := strings.Fields(s)
	if len(f) < 2 {
		return nil, nil
	}
	a, e1 := strconv.ParseFloat(f[0], 64)
	b, e2 := strconv.ParseFloat(f[1], 64)
	if e1 != nil || e2 != nil {
		return nil, nil
	}
	return fptr(a), fptr(b)
}

func readSwapPct(proc string) *float64 {
	s, ok := readFile(join(proc, "meminfo"))
	if !ok {
		return nil
	}
	var total, free float64
	var seenT, seenF bool
	for _, line := range strings.Split(s, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		v, err := strconv.ParseFloat(f[1], 64)
		if err != nil {
			continue
		}
		switch f[0] {
		case "SwapTotal:":
			total, seenT = v, true
		case "SwapFree:":
			free, seenF = v, true
		}
	}
	if !seenT || !seenF {
		return nil
	}
	if total == 0 {
		return fptr(0) // no swap configured: measured, nothing used
	}
	return pct(total-free, total)
}

func readOOMKills(proc string) *uint64 {
	s, ok := readFile(join(proc, "vmstat"))
	if !ok {
		return nil
	}
	for _, line := range strings.Split(s, "\n") {
		if rest, ok := strings.CutPrefix(line, "oom_kill "); ok {
			if v, err := strconv.ParseUint(strings.TrimSpace(rest), 10, 64); err == nil {
				return &v
			}
		}
	}
	return nil
}

// diskCounters are the cumulative /proc/diskstats values for one device.
type diskCounters struct {
	ios, ioMs, readMs, writeMs uint64
}

func readDiskCounters(proc, device string) *diskCounters {
	if device == "" {
		return nil
	}
	name := filepath.Base(device)
	f, err := os.Open(join(proc, "diskstats"))
	if err != nil {
		return nil
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fl := strings.Fields(sc.Text())
		if len(fl) < 14 || fl[2] != name {
			continue
		}
		u := func(i int) uint64 { v, _ := strconv.ParseUint(fl[i], 10, 64); return v }
		return &diskCounters{ios: u(3) + u(7), readMs: u(6), writeMs: u(10), ioMs: u(12)}
	}
	return nil
}

func diskRates(prev, cur diskCounters, dtSec float64) (util, await *float64) {
	if cur.ioMs < prev.ioMs || cur.ios < prev.ios {
		return nil, nil
	}
	util = pct(float64(cur.ioMs-prev.ioMs), dtSec*1000)
	if dIO := cur.ios - prev.ios; dIO > 0 {
		ms := float64(cur.readMs-prev.readMs) + float64(cur.writeMs-prev.writeMs)
		await = fptr(ms / float64(dIO))
	} else {
		await = fptr(0)
	}
	return util, await
}

// ── mounts / filesystem (shared datadir -> device resolution) ───────────────

type mountInfo struct {
	Device, Mountpoint string
	ReadOnly           bool
}

// resolveMount returns the mount holding path: the longest mountpoint prefix
// in <proc>/mounts. Device names are resolved through /dev symlinks so
// /dev/mapper/x maps to the dm-N entry that /proc/diskstats uses.
func resolveMount(proc, path string) *mountInfo {
	f, err := os.Open(join(proc, "mounts"))
	if err != nil {
		return nil
	}
	defer f.Close()
	path = filepath.Clean(path)
	var best *mountInfo
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fl := strings.Fields(sc.Text())
		if len(fl) < 4 {
			continue
		}
		mp := unescapeMount(fl[1])
		if !(path == mp || mp == "/" || strings.HasPrefix(path, mp+"/")) {
			continue
		}
		if best != nil && len(mp) < len(best.Mountpoint) {
			continue
		}
		ro := false
		for _, o := range strings.Split(fl[3], ",") {
			if o == "ro" {
				ro = true
			}
		}
		best = &mountInfo{Device: fl[0], Mountpoint: mp, ReadOnly: ro}
	}
	if best == nil {
		return nil
	}
	if strings.HasPrefix(best.Device, "/dev/") {
		if real, err := filepath.EvalSymlinks(best.Device); err == nil {
			best.Device = real
		}
	}
	return best
}

func unescapeMount(s string) string {
	return strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`).Replace(s)
}

func readFSHealth(datadir string, mnt *mountInfo) *FSHealth {
	h := &FSHealth{}
	if mnt != nil {
		ro := mnt.ReadOnly
		h.ReadOnly = &ro
		h.Mountpoint = mnt.Mountpoint
		h.Device = mnt.Device
	}
	if u, err := disk.Usage(datadir); err == nil && u.InodesTotal > 0 {
		h.InodesUsedPct = fptr(u.InodesUsedPercent)
		free := u.InodesFree
		h.InodesFree = &free
	}
	if *h == (FSHealth{}) {
		return nil
	}
	return h
}

// ── network ──────────────────────────────────────────────────────────────────

type netCounters struct {
	rxPkts, rxErrs, rxDrop, txPkts, txErrs, txDrop uint64
}

func isVirtualNIC(n string) bool {
	for _, p := range []string{"lo", "veth", "docker", "br-", "virbr", "cni", "flannel", "cali", "tun", "tap"} {
		if n == p || (p != "lo" && strings.HasPrefix(n, p)) {
			return true
		}
	}
	return false
}

func readNetCounters(proc string) *netCounters {
	f, err := os.Open(join(proc, "net", "dev"))
	if err != nil {
		return nil
	}
	defer f.Close()
	var c netCounters
	seen := false
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		name, rest, ok := strings.Cut(sc.Text(), ":")
		if !ok || isVirtualNIC(strings.TrimSpace(name)) {
			continue
		}
		fl := strings.Fields(rest)
		if len(fl) < 12 {
			continue
		}
		u := func(i int) uint64 { v, _ := strconv.ParseUint(fl[i], 10, 64); return v }
		c.rxPkts += u(1)
		c.rxErrs += u(2)
		c.rxDrop += u(3)
		c.txPkts += u(9)
		c.txErrs += u(10)
		c.txDrop += u(11)
		seen = true
	}
	if !seen {
		return nil
	}
	return &c
}

func netRates(p, c netCounters) (rx, tx, drop *float64) {
	if c.rxPkts < p.rxPkts || c.txPkts < p.txPkts || c.rxErrs < p.rxErrs || c.txErrs < p.txErrs ||
		c.rxDrop < p.rxDrop || c.txDrop < p.txDrop {
		return nil, nil, nil // counter reset
	}
	dRx, dTx := float64(c.rxPkts-p.rxPkts), float64(c.txPkts-p.txPkts)
	rx = pct(float64(c.rxErrs-p.rxErrs), dRx+float64(c.rxErrs-p.rxErrs))
	tx = pct(float64(c.txErrs-p.txErrs), dTx+float64(c.txErrs-p.txErrs))
	drop = pct(float64(c.rxDrop-p.rxDrop+c.txDrop-p.txDrop), dRx+dTx+float64(c.rxDrop-p.rxDrop+c.txDrop-p.txDrop))
	return
}

type tcpCounters struct{ retrans, out uint64 }

func readTCP(proc string) *tcpCounters {
	s, ok := readFile(join(proc, "net", "snmp"))
	if !ok {
		return nil
	}
	var hdr []string
	for _, line := range strings.Split(s, "\n") {
		rest, ok := strings.CutPrefix(line, "Tcp:")
		if !ok {
			continue
		}
		fl := strings.Fields(rest)
		if hdr == nil {
			hdr = fl
			continue
		}
		var c tcpCounters
		found := 0
		for i, k := range hdr {
			if i >= len(fl) {
				break
			}
			v, err := strconv.ParseUint(fl[i], 10, 64)
			if err != nil {
				continue
			}
			switch k {
			case "RetransSegs":
				c.retrans = v
				found++
			case "OutSegs":
				c.out = v
				found++
			}
		}
		if found == 2 {
			return &c
		}
		return nil
	}
	return nil
}

func tcpRetransPct(p, c tcpCounters) *float64 {
	if c.out < p.out || c.retrans < p.retrans {
		return nil
	}
	return pct(float64(c.retrans-p.retrans), float64(c.out-p.out))
}

func readConntrackPct(proc string) *float64 {
	cnt, ok1 := readUint(join(proc, "sys", "net", "netfilter", "nf_conntrack_count"))
	max, ok2 := readUint(join(proc, "sys", "net", "netfilter", "nf_conntrack_max"))
	if !ok1 || !ok2 {
		return nil
	}
	return pct(float64(cnt), float64(max))
}

func readFDPct(proc string) *float64 {
	s, ok := readFile(join(proc, "sys", "fs", "file-nr"))
	if !ok {
		return nil
	}
	fl := strings.Fields(s)
	max, ok2 := readUint(join(proc, "sys", "fs", "file-max"))
	if len(fl) < 3 || !ok2 {
		return nil
	}
	alloc, err := strconv.ParseFloat(fl[0], 64)
	if err != nil {
		return nil
	}
	return pct(alloc, float64(max))
}
