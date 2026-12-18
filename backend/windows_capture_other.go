//go:build !windows

package main

import "errors"

var errWindowCaptureUnsupported = errors.New("not supported on this platform")

type DesktopWindowInfo struct {
	HWND        string `json:"hwnd"`
	Title       string `json:"title"`
	ProcessName string `json:"processName"`
	PID         uint32 `json:"pid"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Minimized   bool   `json:"minimized"`
	Priority    bool   `json:"priority"`
}

func ListDesktopWindows() []DesktopWindowInfo { return []DesktopWindowInfo{} }

func parseHWNDString(raw string) (uintptr, error) { return 0, errWindowCaptureUnsupported }

func CaptureWindowThumbnailJPEG(hwnd uintptr, maxWidth int) ([]byte, bool, error) {
	return nil, false, errWindowCaptureUnsupported
}

func FocusDesktopWindow(hwnd uintptr) error { return errWindowCaptureUnsupported }
