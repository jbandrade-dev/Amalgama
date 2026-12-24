package main

import (
	"net/http"
	"strings"
)

func (s *Server) handleDesktopWindowsList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"windows": ListDesktopWindows(),
	})
}

func (s *Server) handleDesktopWindowAction(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/windows/")
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) != 2 {
		writeAPIError(w, r, errInvalidInput("expected /api/windows/{hwnd}/{thumbnail|focus}"))
		return
	}
	hwnd, err := parseHWNDString(parts[0])
	if err != nil {
		writeAPIError(w, r, errInvalidInput(err.Error()))
		return
	}

	switch parts[1] {
	case "thumbnail":
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		jpg, minimized, err := s.limits.thumbs.get(hwnd, func() ([]byte, bool, error) { return CaptureWindowThumbnailJPEG(hwnd, 640) })
		if err != nil {
			writeAPIError(w, r, errNotFound(err.Error()))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if minimized {
			w.Header().Set("X-Window-Minimized", "true")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("X-Window-Minimized", "false")
		w.Header().Set("Content-Type", "image/jpeg")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(jpg)

	case "focus":
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if err := FocusDesktopWindow(hwnd); err != nil {
			writeAPIError(w, r, errNotFound(err.Error()))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	default:
		writeAPIError(w, r, errNotFound("unknown window action"))
	}
}
