//go:build windows

package main

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const procThreadAttributePseudoConsole uintptr = 0x00020016

var procUpdateProcThreadAttribute = windows.NewLazySystemDLL("kernel32.dll").NewProc("UpdateProcThreadAttribute")

type ConPTY struct {
	hpc          windows.Handle
	cmdIn        *os.File
	cmdOut       *os.File
	procHandle   windows.Handle
	threadHandle windows.Handle
	jobHandle    windows.Handle
	pid          uint32
	closeOnce    sync.Once
}

func createEnvBlock(env []string) *uint16 {
	if len(env) == 0 {
		return nil
	}
	var total int
	for _, s := range env {
		total += len(s) + 1
	}
	total++
	buf := make([]uint16, 0, total)
	for _, s := range env {
		if strings.IndexByte(s, 0) != -1 {
			continue
		}
		u := utf16.Encode([]rune(s))
		buf = append(buf, u...)
		buf = append(buf, 0)
	}
	buf = append(buf, 0)
	return &buf[0]
}

func StartConPTY(commandLine string, workDir string, env []string, cols, rows int16) (*ConPTY, error) {
	if cols < 10 {
		cols = 80
	}
	if rows < 5 {
		rows = 24
	}

	var ptyInRead, cmdInWrite windows.Handle
	if err := windows.CreatePipe(&ptyInRead, &cmdInWrite, nil, 0); err != nil {
		return nil, fmt.Errorf("create input pipe: %w", err)
	}

	var cmdOutRead, ptyOutWrite windows.Handle
	if err := windows.CreatePipe(&cmdOutRead, &ptyOutWrite, nil, 0); err != nil {
		windows.CloseHandle(ptyInRead)
		windows.CloseHandle(cmdInWrite)
		return nil, fmt.Errorf("create output pipe: %w", err)
	}

	size := windows.Coord{X: cols, Y: rows}
	var hpc windows.Handle
	if err := windows.CreatePseudoConsole(size, ptyInRead, ptyOutWrite, 0, &hpc); err != nil {
		windows.CloseHandle(ptyInRead)
		windows.CloseHandle(cmdInWrite)
		windows.CloseHandle(cmdOutRead)
		windows.CloseHandle(ptyOutWrite)
		return nil, fmt.Errorf("CreatePseudoConsole: %w", err)
	}

	// PseudoConsole duplicates the handles it needs; close child pipe ends immediately
	windows.CloseHandle(ptyInRead)
	windows.CloseHandle(ptyOutWrite)

	attrList, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		windows.ClosePseudoConsole(hpc)
		windows.CloseHandle(cmdInWrite)
		windows.CloseHandle(cmdOutRead)
		return nil, fmt.Errorf("NewProcThreadAttributeList: %w", err)
	}
	defer attrList.Delete()

	// Win32 UpdateProcThreadAttribute for PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
	// expects the HPCON handle value itself as lpValue, not a pointer to HPCON.
	// Passing that value through unsafe.Pointer makes vet flag it, so the call
	// goes through kernel32 with the handle as a plain uintptr.
	if r1, _, callErr := procUpdateProcThreadAttribute.Call(
		uintptr(unsafe.Pointer(attrList.List())),
		0,
		procThreadAttributePseudoConsole,
		uintptr(hpc),
		unsafe.Sizeof(hpc),
		0,
		0,
	); r1 == 0 {
		if callErr == nil {
			callErr = fmt.Errorf("returned 0")
		}
		windows.ClosePseudoConsole(hpc)
		windows.CloseHandle(cmdInWrite)
		windows.CloseHandle(cmdOutRead)
		return nil, fmt.Errorf("UpdateProcThreadAttribute: %w", callErr)
	}

	// Create a Job Object so closing this PTY cleanly kills the entire process tree
	jobHandle, jobErr := windows.CreateJobObject(nil, nil)
	if jobErr == nil {
		info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		_, _ = windows.SetInformationJobObject(
			jobHandle,
			windows.JobObjectExtendedLimitInformation,
			uintptr(unsafe.Pointer(&info)),
			uint32(unsafe.Sizeof(info)),
		)
	}

	var siEx windows.StartupInfoEx
	siEx.StartupInfo.Cb = uint32(unsafe.Sizeof(siEx))
	siEx.StartupInfo.Flags = windows.STARTF_USESTDHANDLES
	siEx.ProcThreadAttributeList = attrList.List()

	cmdLinePtr, err := windows.UTF16PtrFromString(commandLine)
	if err != nil {
		if jobHandle != 0 {
			windows.CloseHandle(jobHandle)
		}
		windows.ClosePseudoConsole(hpc)
		windows.CloseHandle(cmdInWrite)
		windows.CloseHandle(cmdOutRead)
		return nil, err
	}

	var workDirPtr *uint16
	if workDir != "" {
		if st, err := os.Stat(workDir); err == nil && st.IsDir() {
			workDirPtr, _ = windows.UTF16PtrFromString(workDir)
		}
	}

	if len(env) == 0 {
		env = BuildRefreshedEnv(os.Environ())
	}
	envBlock := createEnvBlock(env)
	var creationFlags uint32 = windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT

	var pi windows.ProcessInformation
	err = windows.CreateProcess(
		nil,
		cmdLinePtr,
		nil,
		nil,
		false,
		creationFlags,
		envBlock,
		workDirPtr,
		&siEx.StartupInfo,
		&pi,
	)
	if err != nil {
		if jobHandle != 0 {
			windows.CloseHandle(jobHandle)
		}
		windows.ClosePseudoConsole(hpc)
		windows.CloseHandle(cmdInWrite)
		windows.CloseHandle(cmdOutRead)
		return nil, fmt.Errorf("CreateProcess(%s): %w", commandLine, err)
	}

	if jobHandle != 0 {
		_ = windows.AssignProcessToJobObject(jobHandle, pi.Process)
	}

	return &ConPTY{
		hpc:          hpc,
		cmdIn:        os.NewFile(uintptr(cmdInWrite), "conpty-in"),
		cmdOut:       os.NewFile(uintptr(cmdOutRead), "conpty-out"),
		procHandle:   pi.Process,
		threadHandle: pi.Thread,
		jobHandle:    jobHandle,
		pid:          pi.ProcessId,
	}, nil
}

func (c *ConPTY) PID() uint32 {
	return c.pid
}

func (c *ConPTY) Read(p []byte) (int, error) {
	return c.cmdOut.Read(p)
}

func (c *ConPTY) Write(p []byte) (int, error) {
	return c.cmdIn.Write(p)
}

func (c *ConPTY) Resize(cols, rows int16) error {
	if cols < 10 {
		cols = 10
	}
	if rows < 5 {
		rows = 5
	}
	return windows.ResizePseudoConsole(c.hpc, windows.Coord{X: cols, Y: rows})
}

func (c *ConPTY) Wait() (uint32, error) {
	_, err := windows.WaitForSingleObject(c.procHandle, windows.INFINITE)
	if err != nil {
		return 1, err
	}
	var exitCode uint32
	if err := windows.GetExitCodeProcess(c.procHandle, &exitCode); err != nil {
		return 0, err
	}
	return exitCode, nil
}

func (c *ConPTY) Close() error {
	c.closeOnce.Do(func() {
		if c.hpc != 0 {
			windows.ClosePseudoConsole(c.hpc)
			c.hpc = 0
		}
		if c.cmdIn != nil {
			_ = c.cmdIn.Close()
		}
		if c.cmdOut != nil {
			_ = c.cmdOut.Close()
		}
		if c.jobHandle != 0 {
			_ = windows.CloseHandle(c.jobHandle)
			c.jobHandle = 0
		}
		if c.threadHandle != 0 {
			_ = windows.CloseHandle(c.threadHandle)
			c.threadHandle = 0
		}
		if c.procHandle != 0 {
			_ = windows.TerminateProcess(c.procHandle, 0)
			_ = windows.CloseHandle(c.procHandle)
			c.procHandle = 0
		}
	})
	return nil
}
