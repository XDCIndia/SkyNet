package main

// Host hardware health (#1184): temperatures, NVMe wear (smartctl, only when
// the binary exists), ECC uncorrectable errors and md RAID degradation. A
// missing path/tool yields an absent field, never an error.

import (
	"context"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// HardwareHealth is the hardware block.
type HardwareHealth struct {
	NVMePercentageUsed  *float64 `json:"nvme_percentage_used,omitempty"`
	NVMeCriticalWarning *int     `json:"nvme_critical_warning,omitempty"`
	TempMaxC            *float64 `json:"temp_max_c,omitempty"`
	ECCUncorrectable    *uint64  `json:"ecc_uncorrectable,omitempty"`
	RAIDDegraded        *int     `json:"raid_degraded,omitempty"`
}

const smartInterval = 10 * time.Minute

// smartRun runs smartctl for one device and returns JSON output.
type smartRun func(ctx context.Context, dev string) ([]byte, error)

type hwSampler struct {
	sys, proc string
	smart     smartRun
	haveSmart func() bool

	mu        sync.Mutex
	smartAt   time.Time
	smartUsed *float64
	smartWarn *int
}

func newHWSampler(sys, proc string) *hwSampler {
	return &hwSampler{sys: sys, proc: proc,
		haveSmart: func() bool { _, err := exec.LookPath("smartctl"); return err == nil },
		smart: func(ctx context.Context, dev string) ([]byte, error) {
			// smartctl exits non-zero for many benign status bits; keep stdout if parseable.
			out, err := exec.CommandContext(ctx, "smartctl", "-j", "-a", dev).Output()
			if len(out) > 0 {
				return out, nil
			}
			return nil, err
		}}
}

func (h *hwSampler) Sample(now time.Time) *HardwareHealth {
	out := &HardwareHealth{}
	out.TempMaxC = readMaxTemp(h.sys)
	out.ECCUncorrectable = readECCUncorrectable(h.sys)
	out.RAIDDegraded = readRAIDDegraded(h.proc)

	h.mu.Lock()
	if h.haveSmart() && (h.smartAt.IsZero() || now.Sub(h.smartAt) >= smartInterval) {
		h.smartAt = now
		h.smartUsed, h.smartWarn = h.sampleSmart()
	}
	out.NVMePercentageUsed, out.NVMeCriticalWarning = h.smartUsed, h.smartWarn
	h.mu.Unlock()

	if *out == (HardwareHealth{}) {
		return nil
	}
	return out
}

// sampleSmart queries every NVMe controller listed in sysfs and keeps the worst.
func (h *hwSampler) sampleSmart() (used *float64, warn *int) {
	devs, _ := filepath.Glob(join(h.sys, "class", "nvme", "nvme*"))
	for _, d := range devs {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		raw, err := h.smart(ctx, "/dev/"+filepath.Base(d))
		cancel()
		if err != nil {
			continue
		}
		u, w, ok := parseSmartNVMe(raw)
		if !ok {
			continue
		}
		if used == nil || u > *used {
			used = fptr(u)
		}
		if warn == nil || w > *warn {
			w := w
			warn = &w
		}
	}
	return
}

func parseSmartNVMe(raw []byte) (used float64, warn int, ok bool) {
	var j struct {
		Log *struct {
			PercentageUsed  *float64 `json:"percentage_used"`
			CriticalWarning *int     `json:"critical_warning"`
		} `json:"nvme_smart_health_information_log"`
	}
	if json.Unmarshal(raw, &j) != nil || j.Log == nil || j.Log.PercentageUsed == nil {
		return 0, 0, false
	}
	w := 0
	if j.Log.CriticalWarning != nil {
		w = *j.Log.CriticalWarning
	}
	return *j.Log.PercentageUsed, w, true
}

// readMaxTemp is the hottest of hwmon (incl. NVMe) and thermal-zone sensors.
func readMaxTemp(sys string) *float64 {
	var files []string
	for _, g := range []string{"class/hwmon/hwmon*/temp*_input", "class/nvme/nvme*/hwmon*/temp*_input", "class/thermal/thermal_zone*/temp"} {
		m, _ := filepath.Glob(join(sys, g))
		files = append(files, m...)
	}
	var max *float64
	for _, f := range files {
		s, ok := readFile(f)
		if !ok {
			continue
		}
		milli, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		c := milli / 1000
		if err != nil || c <= -50 || c > 150 { // unplugged/garbage sensor
			continue
		}
		if max == nil || c > *max {
			v := c
			max = &v
		}
	}
	if max == nil {
		return nil
	}
	return fptr(*max)
}

func readECCUncorrectable(sys string) *uint64 {
	files, _ := filepath.Glob(join(sys, "devices", "system", "edac", "mc", "mc*", "ue_count"))
	if len(files) == 0 {
		return nil
	}
	var sum uint64
	seen := false
	for _, f := range files {
		if v, ok := readUint(f); ok {
			sum += v
			seen = true
		}
	}
	if !seen {
		return nil
	}
	return &sum
}

// readRAIDDegraded counts md arrays whose member bitmap ([UU_]) shows a hole.
// nil when /proc/mdstat is absent (md not loaded).
func readRAIDDegraded(proc string) *int {
	s, ok := readFile(join(proc, "mdstat"))
	if !ok {
		return nil
	}
	n := 0
	for _, line := range strings.Split(s, "\n") {
		l := strings.TrimSpace(line)
		i, j := strings.LastIndex(l, "["), strings.LastIndex(l, "]")
		if !strings.Contains(l, "blocks") || i < 0 || j < i {
			continue
		}
		if strings.Contains(l[i:j], "_") {
			n++
		}
	}
	return &n
}
