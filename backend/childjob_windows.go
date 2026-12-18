//go:build windows

package main

import (
	"errors"
	"fmt"
	"os/exec"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// childJob is a process-wide Job Object with KILL_ON_JOB_CLOSE. The engine
// never closes the handle, so Windows closes it when the engine exits for any
// reason (including TerminateProcess, which is how Electron stops it) and kills
// every process assigned to the job. Without it the Node gateway outlives the
// engine and keeps its port.
var (
	childJobOnce   sync.Once
	childJobHandle windows.Handle
	childJobErr    error
)

func childJob() (windows.Handle, error) {
	childJobOnce.Do(func() {
		h, err := windows.CreateJobObject(nil, nil)
		if err != nil {
			childJobErr = err
			return
		}
		// Heap-allocated: the address is passed as a uintptr through a plain Go
		// function, and a stack-allocated value could move if the stack grew.
		info := new(windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION)
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		_, err = windows.SetInformationJobObject(
			h,
			windows.JobObjectExtendedLimitInformation,
			uintptr(unsafe.Pointer(info)),
			uint32(unsafe.Sizeof(*info)),
		)
		runtime.KeepAlive(info)
		if err != nil {
			_ = windows.CloseHandle(h)
			childJobErr = err
			return
		}
		childJobHandle = h
	})
	return childJobHandle, childJobErr
}

// prepareChildForJob makes cmd start suspended, so it cannot run a single
// instruction before killChildWithParent has put it in the job. Call it before
// cmd.Start, and always call killChildWithParent after a successful Start:
// that is what resumes the child.
func prepareChildForJob(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED
}

// killChildWithParent ties a started child to the engine's lifetime and then
// resumes it. A job failure is returned but the child still runs; if the child
// cannot be resumed it is killed, because a suspended process is useless.
func killChildWithParent(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := uint32(cmd.Process.Pid)
	jobErr := assignToChildJob(pid)
	if cmd.SysProcAttr != nil && cmd.SysProcAttr.CreationFlags&windows.CREATE_SUSPENDED != 0 {
		if err := resumeProcess(pid); err != nil {
			_ = cmd.Process.Kill()
			return fmt.Errorf("resume child: %w", err)
		}
	}
	return jobErr
}

func assignToChildJob(pid uint32) error {
	job, err := childJob()
	if err != nil {
		return err
	}
	ph, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(ph)
	return windows.AssignProcessToJobObject(job, ph)
}

// resumeProcess resumes every thread of pid. A process created suspended has
// exactly one, its main thread.
func resumeProcess(pid uint32) error {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snap)
	var te windows.ThreadEntry32
	te.Size = uint32(unsafe.Sizeof(te))
	resumed := 0
	var lastErr error
	for err = windows.Thread32First(snap, &te); err == nil; err = windows.Thread32Next(snap, &te) {
		if te.OwnerProcessID != pid {
			continue
		}
		th, oerr := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, te.ThreadID)
		if oerr != nil {
			lastErr = oerr
			continue
		}
		if _, rerr := windows.ResumeThread(th); rerr != nil {
			lastErr = rerr
		} else {
			resumed++
		}
		_ = windows.CloseHandle(th)
	}
	if resumed == 0 {
		if lastErr == nil {
			lastErr = errors.New("no thread found for the child process")
		}
		return lastErr
	}
	return nil
}
