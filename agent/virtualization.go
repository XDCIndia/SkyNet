package main

import (
	"os"
	"runtime"
	"strings"
)

// vmProductMarkers are substrings of DMI product/vendor names that identify a
// hypervisor guest (#1155).
var vmProductMarkers = []string{
	"kvm", "qemu", "vmware", "virtualbox", "xen", "hyper-v", "virtual machine",
	"amazon ec2", "google compute", "openstack", "bochs", "parallels",
}

// isVirtualFromSignals decides VM vs bare metal from the raw signals; pure so
// it is unit-testable. Returns nil when no signal was readable.
func isVirtualFromSignals(dmi []string, cpuinfo string) *bool {
	if len(dmi) == 0 && cpuinfo == "" {
		return nil
	}
	for _, d := range dmi {
		l := strings.ToLower(d)
		for _, m := range vmProductMarkers {
			if strings.Contains(l, m) {
				v := true
				return &v
			}
		}
	}
	v := strings.Contains(cpuinfo, " hypervisor")
	return &v
}

// detectVirtual reads Linux DMI + /proc/cpuinfo; nil on other platforms.
func detectVirtual() *bool {
	if runtime.GOOS != "linux" {
		return nil
	}
	var dmi []string
	for _, p := range []string{"/sys/class/dmi/id/product_name", "/sys/class/dmi/id/sys_vendor"} {
		if b, err := os.ReadFile(p); err == nil {
			dmi = append(dmi, string(b))
		}
	}
	cpuinfo := ""
	if b, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		cpuinfo = string(b)
	}
	return isVirtualFromSignals(dmi, cpuinfo)
}
