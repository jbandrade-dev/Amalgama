package main

import (
	"embed"
	"io/fs"
)

// webdist holds the built frontend (copied from dist/ by scripts/build-go.cjs).
// Only .placeholder is committed, so a plain `go build` still compiles.
//
//go:embed all:webdist
var webEmbedFS embed.FS

// embeddedWebRoot returns the embedded frontend rooted at webdist, or nil.
func embeddedWebRoot() fs.FS {
	sub, err := fs.Sub(webEmbedFS, "webdist")
	if err != nil {
		return nil
	}
	return sub
}
