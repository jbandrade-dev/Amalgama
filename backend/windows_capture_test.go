//go:build windows

package main

import (
	"bytes"
	"image/jpeg"
	"testing"
)

func TestEncodeBGRAToThumbnailJPEG(t *testing.T) {
	srcW, srcH := 1280, 720
	bgra := make([]byte, srcW*srcH*4)
	for i := 0; i < len(bgra); i += 4 {
		bgra[i] = 200   // B
		bgra[i+1] = 100 // G
		bgra[i+2] = 50  // R
		bgra[i+3] = 255 // A
	}

	jpg, err := encodeBGRAToThumbnailJPEG(bgra, srcW, srcH, 640)
	if err != nil {
		t.Fatalf("encodeBGRAToThumbnailJPEG failed: %v", err)
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(jpg))
	if err != nil {
		t.Fatalf("output is not valid JPEG: %v", err)
	}
	if cfg.Width != 640 || cfg.Height != 360 {
		t.Fatalf("expected 640x360 thumbnail, got %dx%d", cfg.Width, cfg.Height)
	}
}

func TestListDesktopWindowsSmoke(t *testing.T) {
	list := ListDesktopWindows()
	// Just ensure enumeration runs cleanly without panicking; capture first non-minimized if available
	for _, w := range list {
		if !w.Minimized && w.Width >= 200 && w.Height >= 120 {
			hwnd, err := parseHWNDString(w.HWND)
			if err != nil {
				t.Fatalf("invalid hwnd %q: %v", w.HWND, err)
			}
			jpg, minimized, err := CaptureWindowThumbnailJPEG(hwnd, 480)
			if err == nil && !minimized && len(jpg) > 0 {
				if _, decErr := jpeg.DecodeConfig(bytes.NewReader(jpg)); decErr != nil {
					t.Fatalf("captured thumbnail for %q is not valid JPEG: %v", w.Title, decErr)
				}
				return
			}
		}
	}
}
