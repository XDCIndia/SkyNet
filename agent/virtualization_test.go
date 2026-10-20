package main

import "testing"

func TestIsVirtualFromSignals(t *testing.T) {
	if isVirtualFromSignals(nil, "") != nil {
		t.Fatal("no signals must give nil")
	}
	if v := isVirtualFromSignals([]string{"KVM\n"}, ""); v == nil || !*v {
		t.Fatal("KVM product must be virtual")
	}
	if v := isVirtualFromSignals([]string{"PowerEdge R740"}, "flags : fpu vme"); v == nil || *v {
		t.Fatal("bare metal expected")
	}
	if v := isVirtualFromSignals([]string{"Standard PC"}, "flags : fpu hypervisor lahf"); v == nil || !*v {
		t.Fatal("hypervisor cpu flag must be virtual")
	}
}
