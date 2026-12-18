//go:build windows

package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

const (
	childJobHelperEnv = "CANVAS_CHILDJOB_HELPER"
	childJobMarkerEnv = "CANVAS_CHILDJOB_MARKER"
)

// TestMain lets the test binary act as a stand-in engine: it starts a
// long-lived grandchild, ties it to its own lifetime, prints the pid and waits
// to be killed.
func TestMain(m *testing.M) {
	if os.Getenv(childJobHelperEnv) == "1" {
		// The marker file proves the grandchild was resumed and really ran.
		cmd := exec.Command("cmd", "/c", "echo started> "+os.Getenv(childJobMarkerEnv)+" && ping -n 120 127.0.0.1 >NUL")
		prepareChildForJob(cmd)
		if err := cmd.Start(); err != nil {
			fmt.Println("ERR start:", err)
			os.Exit(2)
		}
		if err := killChildWithParent(cmd); err != nil {
			fmt.Println("ERR job:", err)
			os.Exit(3)
		}
		fmt.Println("PID", cmd.Process.Pid)
		time.Sleep(2 * time.Minute)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func processAlive(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == 259 // STILL_ACTIVE
}

func TestChildDiesWhenParentIsKilled(t *testing.T) {
	helper := exec.Command(os.Args[0], "-test.run=^$")
	marker := filepath.Join(t.TempDir(), "started.txt")
	helper.Env = append(os.Environ(), childJobHelperEnv+"=1", childJobMarkerEnv+"="+marker)
	out, err := helper.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	defer helper.Process.Kill()

	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil {
		t.Fatalf("helper output: %v", err)
	}
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "PID ") {
		t.Fatalf("helper failed: %s", line)
	}
	pid, err := strconv.Atoi(strings.TrimPrefix(line, "PID "))
	if err != nil {
		t.Fatal(err)
	}
	if !processAlive(pid) {
		t.Fatalf("grandchild %d should be running before the parent is killed", pid)
	}
	ran := false
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		if _, err := os.Stat(marker); err == nil {
			ran = true
			break
		}
	}
	if !ran {
		t.Fatalf("grandchild %d never ran: it was started suspended and not resumed", pid)
	}

	// TerminateProcess, like Electron's child.kill(): no shutdown code runs.
	if err := helper.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = helper.Wait()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = exec.Command("taskkill", "/F", "/PID", strconv.Itoa(pid)).Run()
	t.Fatalf("grandchild %d outlived its killed parent", pid)
}
