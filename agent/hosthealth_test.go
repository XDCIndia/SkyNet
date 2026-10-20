package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func put(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func approx(t *testing.T, name string, got *float64, want float64) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s: nil, want %v", name, want)
	}
	if d := *got - want; d > 0.01 || d < -0.01 {
		t.Fatalf("%s: %v want %v", name, *got, want)
	}
}

func TestMissingSourcesAreUnmeasuredNotErrors(t *testing.T) {
	m := newHostHealthMonitorAt(t.TempDir(), t.TempDir(), t.TempDir())
	h := m.Collect(time.Now(), nil)
	if h == nil {
		t.Fatal("nil block")
	}
	if h.Saturation != nil || h.Network != nil || h.Hardware != nil || h.BootTime != nil || h.ClientProcess != nil {
		t.Fatalf("expected all absent, got %+v", h)
	}
	b, _ := json.Marshal(h)
	if strings.Contains(string(b), "null") {
		t.Fatalf("absent fields must be omitted: %s", b)
	}
}

func TestSaturationAndRates(t *testing.T) {
	proc, sys := t.TempDir(), t.TempDir()
	put(t, proc, "pressure/cpu", "some avg10=1.50 avg60=0.00 avg300=0.00 total=1\n")
	put(t, proc, "pressure/io", "some avg10=42.25 avg60=0.00 avg300=0.00 total=1\nfull avg10=9.00 avg60=0 avg300=0 total=0\n")
	put(t, proc, "pressure/memory", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\n")
	put(t, proc, "loadavg", "2.50 1.75 1.00 1/200 999\n")
	put(t, proc, "meminfo", "SwapTotal:       1000 kB\nSwapFree:         750 kB\n")
	put(t, proc, "vmstat", "nr_free 1\noom_kill 2\n")
	put(t, proc, "mounts", "/dev/root / ext4 rw 0 0\n/dev/sdb1 /data ext4 ro,relatime 0 0\n")
	// reads=f3 readMs=f6 writes=f7 writeMs=f10 ioMs=f12
	put(t, proc, "diskstats", "   8  17 sdb1 100 0 0 1000 100 0 0 1000 0 2000 0\n")
	h := newHostHealthMonitorAt(proc, sys, "/data/xdc")
	t0 := time.Unix(1000, 0)
	first := h.Collect(t0, nil)
	if first.Saturation.OOMKillsDelta != nil || first.Saturation.IOUtilPct != nil {
		t.Fatal("first sample must not report deltas")
	}
	approx(t, "psi io", first.Saturation.PSIIOSomePct, 42.25)
	approx(t, "swap", first.Saturation.SwapUsedPct, 25)
	approx(t, "load1", first.Saturation.Load1, 2.5)
	if first.Filesystem == nil || first.Filesystem.Mountpoint != "/data" || !*first.Filesystem.ReadOnly {
		t.Fatalf("fs: %+v", first.Filesystem)
	}

	put(t, proc, "vmstat", "oom_kill 5\n")
	// +10s wall, +5000ms io_time => 50% util; +100 ios, +1000ms => 10ms await
	put(t, proc, "diskstats", "   8  17 sdb1 150 0 0 1500 150 0 0 1500 0 7000 0\n")
	second := h.Collect(t0.Add(10*time.Second), nil)
	if second.Saturation.OOMKillsDelta == nil || *second.Saturation.OOMKillsDelta != 3 {
		t.Fatalf("oom delta %v", second.Saturation.OOMKillsDelta)
	}
	approx(t, "io util", second.Saturation.IOUtilPct, 50)
	approx(t, "io await", second.Saturation.IOAwaitMs, 10)
}

func TestMountResolutionLongestPrefixAndEscapes(t *testing.T) {
	proc := t.TempDir()
	put(t, proc, "mounts", "/dev/a / ext4 rw 0 0\n/dev/b /data ext4 rw 0 0\n/dev/c /data/xdc\\040chain xfs rw 0 0\n")
	if m := resolveMount(proc, "/data/xdc chain/geth"); m == nil || m.Device != "/dev/c" {
		t.Fatalf("%+v", m)
	}
	if m := resolveMount(proc, "/database"); m == nil || m.Mountpoint != "/" {
		t.Fatalf("prefix must respect path boundary: %+v", m)
	}
}

func TestNetworkHealth(t *testing.T) {
	proc := t.TempDir()
	dev := func(rxp, rxe, rxd, txp, txe, txd int) string {
		return "Inter-|   Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n" +
			"    lo: 9 9 0 0 0 0 0 0 9 9 0 0 0 0 0 0\n" +
			"  eth0: 1 " + itoa(rxp) + " " + itoa(rxe) + " " + itoa(rxd) + " 0 0 0 0 1 " + itoa(txp) + " " + itoa(txe) + " " + itoa(txd) + " 0 0 0 0\n"
	}
	snmp := func(out, re int) string {
		return "Tcp: RtoAlgorithm RetransSegs OutSegs\nTcp: 1 " + itoa(re) + " " + itoa(out) + "\n"
	}
	put(t, proc, "net/dev", dev(1000, 0, 0, 1000, 0, 0))
	put(t, proc, "net/snmp", snmp(1000, 0))
	put(t, proc, "sys/net/netfilter/nf_conntrack_count", "800\n")
	put(t, proc, "sys/net/netfilter/nf_conntrack_max", "1000\n")
	put(t, proc, "sys/fs/file-nr", "500\t0\t10000\n")
	put(t, proc, "sys/fs/file-max", "10000\n")
	h := newHostHealthMonitorAt(proc, t.TempDir(), "/")
	h.Collect(time.Unix(1, 0), nil)
	put(t, proc, "net/dev", dev(2000, 10, 20, 2000, 0, 0)) // rx: 10 errs / (1000+10)
	put(t, proc, "net/snmp", snmp(2000, 50))               // 50/1000
	n := h.Collect(time.Unix(31, 0), nil).Network
	approx(t, "rx err", n.RxErrPct, 0.99)
	if n.TxErrPct == nil || *n.TxErrPct != 0 {
		t.Fatalf("tx err %v", n.TxErrPct)
	}
	approx(t, "retrans", n.TCPRetransPct, 5)
	approx(t, "conntrack", n.ConntrackUsedPct, 80)
	approx(t, "fd", n.FDUsedPct, 5)
	if n.DropPct == nil || *n.DropPct <= 0 {
		t.Fatal("drop pct")
	}
}

func itoa(i int) string { b, _ := json.Marshal(i); return string(b) }

func TestBootTimeAndMaintenanceMarker(t *testing.T) {
	proc := t.TempDir()
	put(t, proc, "stat", "cpu 1 2\nbtime 1700000000\n")
	put(t, proc, "uptime", "12345.67 999.0\n")
	h := newHostHealthMonitorAt(proc, t.TempDir(), "/")
	h.maintFile = filepath.Join(t.TempDir(), "maint")
	got := h.Collect(time.Now(), nil)
	if *got.BootTime != 1700000000 || got.PlannedMaintenance {
		t.Fatalf("%+v", got)
	}
	_ = os.WriteFile(h.maintFile, nil, 0o644)
	if !h.Collect(time.Now(), nil).PlannedMaintenance {
		t.Fatal("maintenance marker not reported")
	}
}

func TestProcessStats(t *testing.T) {
	proc := t.TempDir()
	put(t, proc, "stat", "btime 1000\n")
	stat := func(ticks int) string {
		// pid (comm with space) S ppid ... utime stime ... starttime at index 19 after ')'
		f := make([]string, 22)
		for i := range f {
			f[i] = "0"
		}
		f[0] = "S"
		f[11] = itoa(ticks)
		f[19] = "5000"
		return "42 (XDC node) " + strings.Join(f, " ") + "\n"
	}
	put(t, proc, "42/stat", stat(1000))
	put(t, proc, "42/status", "Name:\tXDC\nVmRSS:\t   2048 kB\nThreads:\t17\n")
	put(t, proc, "42/fd/0", "")
	put(t, proc, "42/fd/1", "")
	h := newHostHealthMonitorAt(proc, t.TempDir(), "/")
	ci := &ClientInfo{Found: true, PID: 42}
	h.Collect(time.Unix(2000, 0), ci)
	put(t, proc, "42/stat", stat(1200)) // +200 ticks = 2s CPU over 10s = 20%
	p := h.Collect(time.Unix(2010, 0), ci).ClientProcess
	approx(t, "cpu", p.CPUPct, 20)
	if *p.RSSBytes != 2048*1024 || *p.Threads != 17 || *p.OpenFDs != 2 || *p.StartTime != 1050 {
		t.Fatalf("%+v", p)
	}
	approx(t, "uptime", p.UptimeSec, 960)
}

func TestUnitFromCgroupAndSystemctl(t *testing.T) {
	proc := t.TempDir()
	put(t, proc, "7/cgroup", "0::/system.slice/xdc-node.service\n")
	u, c := unitFromCgroup(proc, 7)
	if u != "xdc-node.service" || c != "" {
		t.Fatalf("%q %q", u, c)
	}
	fake := func(ctx context.Context, unit string) (string, error) {
		if unit != "xdc-node.service" {
			t.Fatalf("unit %q", unit)
		}
		return "Result=success\nNRestarts=4\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Mon 2026-10-19 10:00:00 UTC\n", nil
	}
	st := collectUnit(proc, 7, "", fake)
	if st == nil || st.ActiveState != "active" || *st.NRestarts != 4 || st.Unit != "xdc-node.service" {
		t.Fatalf("%+v", st)
	}
	failing := func(context.Context, string) (string, error) { return "", os.ErrNotExist }
	if collectUnit(proc, 7, "", failing) != nil {
		t.Fatal("tool failure must yield nil")
	}
	put(t, proc, "8/cgroup", "0::/system.slice/evil;rm -rf.service\n")
	if u, _ := unitFromCgroup(proc, 8); u != "" {
		t.Fatalf("unsafe unit name accepted: %q", u)
	}
}

func TestDockerUnitAndStatsOverFakeSocket(t *testing.T) {
	id := strings.Repeat("ab", 32)
	proc := t.TempDir()
	put(t, proc, "9/cgroup", "0::/docker/"+id+"\n")
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Skip("unix sockets unavailable")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/containers/"+id[:12]+"/json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"RestartCount":3,"State":{"Status":"running","OOMKilled":true}}`))
	})
	mux.HandleFunc("/containers/"+id[:12]+"/stats", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"cpu_stats":{"cpu_usage":{"total_usage":300},"system_cpu_usage":1000,"online_cpus":2},"precpu_stats":{"cpu_usage":{"total_usage":100},"system_cpu_usage":800},"memory_stats":{"usage":5000,"stats":{"inactive_file":1000}}}`))
	})
	mux.HandleFunc("/containers/"+id+"/json", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"RestartCount":3,"State":{"Status":"running","OOMKilled":true}}`))
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	defer srv.Close()

	u := collectUnit(proc, 9, sock, nil)
	if u == nil || u.Manager != "docker" || *u.NRestarts != 3 || !*u.OOMKilled {
		t.Fatalf("%+v", u)
	}
	cs := collectContainerStats(sock, u.ContainerID)
	approx(t, "container cpu", cs.CPUPct, 200) // 200/200 * 2 cpus * 100
	if *cs.MemBytes != 4000 || *cs.RestartCount != 3 {
		t.Fatalf("%+v", cs)
	}
	if collectContainerStats(filepath.Join(t.TempDir(), "none.sock"), u.ContainerID) != nil {
		t.Fatal("unreachable docker must yield nil")
	}
}

func TestHardwareHealth(t *testing.T) {
	sys, proc := t.TempDir(), t.TempDir()
	put(t, sys, "class/hwmon/hwmon0/temp1_input", "45000\n")
	put(t, sys, "class/thermal/thermal_zone0/temp", "71500\n")
	put(t, sys, "class/hwmon/hwmon1/temp1_input", "-99000\n") // garbage ignored
	put(t, sys, "devices/system/edac/mc/mc0/ue_count", "2\n")
	put(t, sys, "devices/system/edac/mc/mc1/ue_count", "1\n")
	put(t, sys, "class/nvme/nvme0/model", "x")
	put(t, proc, "mdstat", "Personalities : [raid1]\nmd0 : active raid1 sdb1[1] sda1[0]\n      1048512 blocks [2/2] [UU]\nmd1 : active raid1 sdc1[0]\n      1048512 blocks [2/1] [U_]\n\nunused devices: <none>\n")
	hw := newHWSampler(sys, proc)
	hw.haveSmart = func() bool { return true }
	calls := 0
	hw.smart = func(ctx context.Context, dev string) ([]byte, error) {
		calls++
		if dev != "/dev/nvme0" {
			t.Fatalf("dev %s", dev)
		}
		return []byte(`{"nvme_smart_health_information_log":{"percentage_used":83,"critical_warning":0}}`), nil
	}
	now := time.Unix(10000, 0)
	h := hw.Sample(now)
	approx(t, "temp", h.TempMaxC, 71.5)
	approx(t, "wear", h.NVMePercentageUsed, 83)
	if *h.ECCUncorrectable != 3 || *h.RAIDDegraded != 1 || *h.NVMeCriticalWarning != 0 {
		t.Fatalf("%+v", h)
	}
	hw.Sample(now.Add(time.Minute))
	if calls != 1 {
		t.Fatalf("smart must be cached for 10 min, calls=%d", calls)
	}
	hw.Sample(now.Add(11 * time.Minute))
	if calls != 2 {
		t.Fatalf("smart must refresh after 10 min, calls=%d", calls)
	}
}

func TestHardwareAbsentToolsAreNil(t *testing.T) {
	hw := newHWSampler(t.TempDir(), t.TempDir())
	hw.haveSmart = func() bool { return false }
	if hw.Sample(time.Now()) != nil {
		t.Fatal("no sensors/tools must yield nil")
	}
}
