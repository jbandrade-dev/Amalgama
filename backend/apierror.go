package main

import (
	"errors"
	"log/slog"
	"net/http"
)

// Stable error codes returned to API clients in the "code" field.
const (
	codeInvalidInput   = "invalid_input"
	codeNotFound       = "not_found"
	codeConflict       = "conflict"
	codeUpstreamFailed = "upstream_failed"
	codeInternal       = "internal"
)

// apiError is an HTTP-facing error with a stable code. Err keeps the real
// cause for logs; it is never sent to the client.
type apiError struct {
	Code    string
	Message string
	Status  int
	Err     error
}

func (e *apiError) Error() string {
	if e.Err != nil {
		return e.Message + ": " + e.Err.Error()
	}
	return e.Message
}

func (e *apiError) Unwrap() error { return e.Err }

func errInvalidInput(msg string) *apiError {
	return &apiError{Code: codeInvalidInput, Message: msg, Status: http.StatusBadRequest}
}

func errNotFound(msg string) *apiError {
	return &apiError{Code: codeNotFound, Message: msg, Status: http.StatusNotFound}
}

func errConflict(msg string) *apiError {
	return &apiError{Code: codeConflict, Message: msg, Status: http.StatusConflict}
}

// errUpstream wraps a failure of something the engine depends on (child
// process, external CLI). msg is the client-safe text; err is logged only.
func errUpstream(msg string, err error) *apiError {
	return &apiError{Code: codeUpstreamFailed, Message: msg, Status: http.StatusBadGateway, Err: err}
}

// errInternal wraps an unexpected failure; the client only sees a generic text.
func errInternal(err error) *apiError {
	return &apiError{Code: codeInternal, Message: "internal error", Status: http.StatusInternalServerError, Err: err}
}

// writeAPIError answers with {"error": <message>, "code": <code>}. The "error"
// field stays a plain string because the frontend reads it. Plain errors are
// treated as internal and their text is not sent to the client.
func writeAPIError(w http.ResponseWriter, r *http.Request, err error) {
	var ae *apiError
	if !errors.As(err, &ae) {
		ae = errInternal(err)
	}
	if ae.Code == codeInternal || ae.Code == codeUpstreamFailed {
		cause := ae.Err
		if cause == nil {
			cause = errors.New(ae.Message)
		}
		slog.Error("api error", "code", ae.Code, "status", ae.Status, "path", r.URL.Path,
			"requestId", requestIDFrom(r.Context()), "err", cause)
	}
	msg := ae.Message
	if ae.Code == codeInternal {
		msg = "internal error"
	}
	writeJSON(w, ae.Status, map[string]any{"error": msg, "code": ae.Code})
}

// decodeError turns a JSON decode failure into a 400 invalid_input.
func decodeError() *apiError { return errInvalidInput("invalid request body") }
