package main

// Set at build time: -ldflags "-X main.version=... -X main.commit=...".
var (
	version = "dev"
	commit  = "unknown"
)

func gatewayHealth() GatewayStatus {
	if g := llmSupervisor.Load(); g != nil {
		return g.Status()
	}
	return GatewayStatus{Unavailable: true, Reason: "not started"}
}
