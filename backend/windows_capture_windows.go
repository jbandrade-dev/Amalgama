//go:build windows

package main

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32DLL                  = windows.NewLazySystemDLL("user32.dll")
	gdi32DLL                   = windows.NewLazySystemDLL("gdi32.dll")
	dwmapiDLL                  = windows.NewLazySystemDLL("dwmapi.dll")
	procEnumWindows            = user32DLL.NewProc("EnumWindows")
	procIsWindow               = user32DLL.NewProc("IsWindow")
	procIsWindowVisible        = user32DLL.NewProc("IsWindowVisible")
	procIsIconic               = user32DLL.NewProc("IsIconic")
	procGetWindowTextLengthW   = user32DLL.NewProc("GetWindowTextLengthW")
	procGetWindowTextW         = user32DLL.NewProc("GetWindowTextW")
	procGetWindowRect          = user32DLL.NewProc("GetWindowRect")
	procGetWindowLongW         = user32DLL.NewProc("GetWindowLongW")
	procGetWindowThreadProcID  = user32DLL.NewProc("GetWindowThreadProcessId")
	procPrintWindow            = user32DLL.NewProc("PrintWindow")
	procGetDC                  = user32DLL.NewProc("GetDC")
	procReleaseDC              = user32DLL.NewProc("ReleaseDC")
	procShowWindow             = user32DLL.NewProc("ShowWindow")
	procSetForegroundWindow    = user32DLL.NewProc("SetForegroundWindow")
	procBringWindowToTop       = user32DLL.NewProc("BringWindowToTop")
	procCreateCompatibleDC     = gdi32DLL.NewProc("CreateCompatibleDC")
	procCreateCompatibleBitmap = gdi32DLL.NewProc("CreateCompatibleBitmap")
	procSelectObject           = gdi32DLL.NewProc("SelectObject")
	procDeleteObject           = gdi32DLL.NewProc("DeleteObject")
	procDeleteDC               = gdi32DLL.NewProc("DeleteDC")
	procGetDIBits              = gdi32DLL.NewProc("GetDIBits")
	procDwmGetWindowAttribute  = dwmapiDLL.NewProc("DwmGetWindowAttribute")
)

const (
	gwlExStyle          = ^uintptr(19) // -20 (GWL_EXSTYLE)
	wsExToolWindow      = 0x00000080
	dwmwaCloaked        = 14
	pwRenderFullContent = 0x00000002
	swRestore           = 9
	biRGB               = 0
	dibRGBColors        = 0
)

type winRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

type bitmapInfoHeader struct {
	BiSize          uint32
	BiWidth         int32
	BiHeight        int32
	BiPlanes        uint16
	BiBitCount      uint16
	BiCompression   uint32
	BiSizeImage     uint32
	BiXPelsPerMeter int32
	BiYPelsPerMeter int32
	BiClrUsed       uint32
	BiClrImportant  uint32
}

type bitmapInfo struct {
	BmiHeader bitmapInfoHeader
	BmiColors [1]uint32
}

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

func isPriorityApp(processName, title string) bool {
	p := strings.ToLower(processName)
	t := strings.ToLower(title)
	keywords := []string{
		"claude", "codex", "chatgpt", "gemini", "cursor", "windsurf",
		"antigravity", "code", "windowsterminal", "figma", "chrome", "msedge", "firefox", "brave", "arc",
	}
	for _, kw := range keywords {
		if strings.Contains(p, kw) || strings.Contains(t, kw) {
			return true
		}
	}
	return false
}

func getWindowTitle(hwnd uintptr) string {
	length, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if length == 0 {
		return ""
	}
	buf := make([]uint16, length+1)
	procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return strings.TrimSpace(windows.UTF16ToString(buf))
}

func isWindowCloaked(hwnd uintptr) bool {
	var cloaked uint32
	hr, _, _ := procDwmGetWindowAttribute.Call(
		hwnd,
		dwmwaCloaked,
		uintptr(unsafe.Pointer(&cloaked)),
		unsafe.Sizeof(cloaked),
	)
	return hr == 0 && cloaked != 0
}

func buildProcessNameMap() map[uint32]string {
	m := make(map[uint32]string, 128)
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return m
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return m
	}
	for {
		name := windows.UTF16ToString(entry.ExeFile[:])
		m[entry.ProcessID] = strings.TrimSuffix(name, filepath.Ext(name))
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return m
}

func ListDesktopWindows() []DesktopWindowInfo {
	var results []DesktopWindowInfo
	procNames := buildProcessNameMap()

	cb := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		visible, _, _ := procIsWindowVisible.Call(hwnd)
		if visible == 0 {
			return 1
		}
		exStyle, _, _ := procGetWindowLongW.Call(hwnd, gwlExStyle)
		if exStyle&wsExToolWindow != 0 {
			return 1
		}
		if isWindowCloaked(hwnd) {
			return 1
		}

		title := getWindowTitle(hwnd)
		if title == "" {
			return 1
		}
		// Skip Windows shell chrome windows
		lowerTitle := strings.ToLower(title)
		if lowerTitle == "program manager" || lowerTitle == "settings" || lowerTitle == "windows input experience" {
			return 1
		}

		minimizedR, _, _ := procIsIconic.Call(hwnd)
		minimized := minimizedR != 0

		var rect winRect
		procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rect)))
		w := int(rect.Right - rect.Left)
		h := int(rect.Bottom - rect.Top)
		if !minimized && (w < 120 || h < 80) {
			return 1
		}

		var pid uint32
		procGetWindowThreadProcID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		procName := procNames[pid]

		results = append(results, DesktopWindowInfo{
			HWND:        strconv.FormatUint(uint64(hwnd), 10),
			Title:       title,
			ProcessName: procName,
			PID:         pid,
			Width:       w,
			Height:      h,
			Minimized:   minimized,
			Priority:    isPriorityApp(procName, title),
		})
		return 1
	})

	procEnumWindows.Call(cb, 0)

	sort.SliceStable(results, func(i, j int) bool {
		if results[i].Priority != results[j].Priority {
			return results[i].Priority
		}
		if results[i].Minimized != results[j].Minimized {
			return !results[i].Minimized
		}
		return strings.ToLower(results[i].Title) < strings.ToLower(results[j].Title)
	})

	return results
}

func parseHWNDString(raw string) (uintptr, error) {
	v, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 64)
	if err != nil || v == 0 {
		return 0, errors.New("invalid window handle")
	}
	return uintptr(v), nil
}

// encodeBGRAToThumbnailJPEG downscales a top-down BGRA buffer and encodes a crisp JPEG thumbnail.
func encodeBGRAToThumbnailJPEG(bgra []byte, srcW, srcH, maxWidth int) ([]byte, error) {
	if srcW <= 0 || srcH <= 0 || len(bgra) < srcW*srcH*4 {
		return nil, errors.New("invalid BGRA source buffer")
	}
	if maxWidth < 160 {
		maxWidth = 640
	}

	dstW, dstH := srcW, srcH
	if srcW > maxWidth {
		dstW = maxWidth
		dstH = max(1, (srcH*maxWidth)/srcW)
	}

	img := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	for y := 0; y < dstH; y++ {
		sy := (y * srcH) / dstH
		rowOffset := sy * srcW * 4
		dstRow := y * img.Stride
		for x := 0; x < dstW; x++ {
			sx := (x * srcW) / dstW
			p := rowOffset + sx*4
			d := dstRow + x*4
			img.Pix[d] = bgra[p+2]   // R
			img.Pix[d+1] = bgra[p+1] // G
			img.Pix[d+2] = bgra[p]   // B
			img.Pix[d+3] = 255       // A
		}
	}

	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 76}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// CaptureWindowThumbnailJPEG captures a live thumbnail of any non-minimized Windows desktop window
// (including hardware-accelerated Electron/Chromium apps like Claude Desktop & Codex Desktop).
func CaptureWindowThumbnailJPEG(hwnd uintptr, maxWidth int) ([]byte, bool, error) {
	if valid, _, _ := procIsWindow.Call(hwnd); valid == 0 {
		return nil, false, errors.New("window no longer exists")
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		return nil, true, nil
	}

	var rect winRect
	if ok, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rect))); ok == 0 {
		return nil, false, errors.New("GetWindowRect failed")
	}
	w := int(rect.Right - rect.Left)
	h := int(rect.Bottom - rect.Top)
	if w <= 0 || h <= 0 || w > 8192 || h > 8192 {
		return nil, false, fmt.Errorf("invalid window dimensions %dx%d", w, h)
	}

	screenDC, _, _ := procGetDC.Call(0)
	if screenDC == 0 {
		return nil, false, errors.New("GetDC failed")
	}
	defer procReleaseDC.Call(0, screenDC)

	memDC, _, _ := procCreateCompatibleDC.Call(screenDC)
	if memDC == 0 {
		return nil, false, errors.New("CreateCompatibleDC failed")
	}
	defer procDeleteDC.Call(memDC)

	hBitmap, _, _ := procCreateCompatibleBitmap.Call(screenDC, uintptr(w), uintptr(h))
	if hBitmap == 0 {
		return nil, false, errors.New("CreateCompatibleBitmap failed")
	}
	defer procDeleteObject.Call(hBitmap)

	oldObj, _, _ := procSelectObject.Call(memDC, hBitmap)
	defer procSelectObject.Call(memDC, oldObj)

	// PW_RENDERFULLCONTENT (0x2) captures DWM / DirectComposition / Electron apps cleanly
	ok, _, _ := procPrintWindow.Call(hwnd, memDC, pwRenderFullContent)
	if ok == 0 {
		ok, _, _ = procPrintWindow.Call(hwnd, memDC, 0)
		if ok == 0 {
			return nil, false, errors.New("PrintWindow failed")
		}
	}

	var bi bitmapInfo
	bi.BmiHeader.BiSize = uint32(unsafe.Sizeof(bi.BmiHeader))
	bi.BmiHeader.BiWidth = int32(w)
	bi.BmiHeader.BiHeight = -int32(h) // top-down DIB
	bi.BmiHeader.BiPlanes = 1
	bi.BmiHeader.BiBitCount = 32
	bi.BmiHeader.BiCompression = biRGB

	buf := make([]byte, w*h*4)
	lines, _, _ := procGetDIBits.Call(
		memDC,
		hBitmap,
		0,
		uintptr(h),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&bi)),
		dibRGBColors,
	)
	if lines == 0 {
		return nil, false, errors.New("GetDIBits failed")
	}

	jpg, err := encodeBGRAToThumbnailJPEG(buf, w, h, maxWidth)
	if err != nil {
		return nil, false, err
	}
	return jpg, false, nil
}

// FocusDesktopWindow restores a minimized window and brings it to the foreground on Windows.
func FocusDesktopWindow(hwnd uintptr) error {
	if valid, _, _ := procIsWindow.Call(hwnd); valid == 0 {
		return errors.New("window no longer exists")
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
	return nil
}
