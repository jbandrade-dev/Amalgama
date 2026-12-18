//go:build windows

package main

import (
	"fmt"
	"os/exec"
	"strings"
)

func resolveShellCommand(shell string) (string, string) {
	findBin := func(bin string) (string, bool) {
		if p, ok := LookPathRefreshed(bin); ok {
			return p, true
		}
		if p, err := exec.LookPath(bin); err == nil {
			return p, true
		}
		return "", false
	}

	switch strings.ToLower(strings.TrimSpace(shell)) {
	case "pwsh":
		if p, ok := findBin("pwsh.exe"); ok {
			return fmt.Sprintf(`"%s" -NoExit -NoLogo`, p), "pwsh"
		}
		return "powershell.exe -NoExit -NoLogo", "powershell"
	case "wsl":
		if _, ok := findBin("wsl.exe"); ok {
			return "wsl.exe", "wsl"
		}
		return "powershell.exe -NoExit -NoLogo", "powershell"
	case "cmd":
		return "cmd.exe /K", "cmd"
	case "bash":
		if p, ok := findBin("bash.exe"); ok {
			return fmt.Sprintf(`"%s" --login -i`, p), "bash"
		}
		return "powershell.exe -NoExit -NoLogo", "powershell"
	default:
		if p, ok := findBin("pwsh.exe"); ok && shell == "auto" {
			return fmt.Sprintf(`"%s" -NoExit -NoLogo`, p), "pwsh"
		}
		return "powershell.exe -NoExit -NoLogo", "powershell"
	}
}
