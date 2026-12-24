package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const environmentsConfigFilename = ".canvas-infinity-environments.json"

type IsolationRuntimeInfo struct {
	ID                 string `json:"id"`
	Label              string `json:"label"`
	IsolationLevel     string `json:"isolationLevel"` // "microvm" | "system-container" | "oci-container" | "linux-subsystem" | "filesystem-only" | "none"
	Available          bool   `json:"available"`
	BinaryPath         string `json:"binaryPath,omitempty"`
	SupportsCheckpoint bool   `json:"supportsCheckpoint"`
	SupportsLiveFork   bool   `json:"supportsLiveFork"`
	SupportsDiskBranch bool   `json:"supportsDiskBranch"`
	Notes              string `json:"notes"`
	// Enforced is true only when the engine really runs sessions inside this
	// runtime. Other runtimes are declared but not applied.
	Enforced bool `json:"enforced"`
}

type IsolationProfile struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Runtime            string `json:"runtime"`
	Image              string `json:"image,omitempty"`
	NetworkPolicy      string `json:"networkPolicy"` // "loopback-only" | "restricted" | "host"
	ReadOnlyRoot       bool   `json:"readOnlyRoot"`
	GitProxyEnabled    bool   `json:"gitProxyEnabled"`
	InjectVaultSecrets bool   `json:"injectVaultSecrets"`
	// Optional resource limits (docker only); zero means the default.
	CPULimit      float64 `json:"cpuLimit,omitempty"`
	MemoryLimitMB int     `json:"memoryLimitMB,omitempty"`
	PidsLimit     int     `json:"pidsLimit,omitempty"`
	CreatedAt     int64   `json:"createdAt"`
}

func DiscoverIsolationRuntimes() []IsolationRuntimeInfo {
	smolPath, smolErr := exec.LookPath("smolvm")
	incusPath, incusErr := exec.LookPath("incus")
	dockerPath, dockerErr := exec.LookPath("docker")
	wslPath, wslErr := exec.LookPath("wsl")

	return []IsolationRuntimeInfo{
		{
			ID:                 "smolvm",
			Label:              "smolvm MicroVM",
			IsolationLevel:     "microvm",
			Available:          smolErr == nil && smolPath != "",
			BinaryPath:         smolPath,
			SupportsCheckpoint: true,
			SupportsLiveFork:   true,
			SupportsDiskBranch: true,
			Notes:              "Isolamento por microVM com checkpoint e fork CoW quando o runtime smolvm e hipervisor (WHP/KVM) estão disponíveis.",
		},
		{
			ID:                 "incus",
			Label:              "Incus System Container / VM",
			IsolationLevel:     "system-container",
			Available:          incusErr == nil && incusPath != "",
			BinaryPath:         incusPath,
			SupportsCheckpoint: true,
			SupportsLiveFork:   false,
			SupportsDiskBranch: true,
			Notes:              "Containers/VMs de sistema com snapshots de disco e cópia; live fork de RAM depende de suporte CRIU/VM.",
		},
		{
			ID:                 "docker",
			Label:              "OCI Container (Docker)",
			IsolationLevel:     "oci-container",
			Available:          dockerErr == nil && dockerPath != "",
			Enforced:           true,
			BinaryPath:         dockerPath,
			SupportsCheckpoint: false,
			SupportsLiveFork:   false,
			SupportsDiskBranch: true,
			Notes:              "Aplicado: a sessão roda em contêiner só com o worktree montado, sem rede (a menos que a política seja host), com limites de CPU, memória e processos.",
		},
		{
			ID:                 "wsl",
			Label:              "WSL2 Linux Subsystem",
			IsolationLevel:     "linux-subsystem",
			Available:          wslErr == nil && wslPath != "",
			BinaryPath:         wslPath,
			SupportsCheckpoint: false,
			SupportsLiveFork:   false,
			SupportsDiskBranch: true,
			Notes:              "Ambiente Linux separado no Windows com compartilhamento de filesystem do host.",
		},
		{
			ID:                 "worktree-local",
			Label:              "Git Worktree + Process Guard",
			IsolationLevel:     "filesystem-only",
			Available:          true,
			SupportsCheckpoint: true,
			SupportsLiveFork:   false,
			SupportsDiskBranch: true,
			Notes:              "Isolamento por branch/diretório em Git Worktree e Win32 JobObject; não isola kernel nem rede do host.",
		},
		{
			ID:                 "host-direct",
			Label:              "Direct Host Shell",
			IsolationLevel:     "none",
			Available:          true,
			SupportsCheckpoint: false,
			SupportsLiveFork:   false,
			SupportsDiskBranch: false,
			Notes:              "Execução direta no diretório/host atual sem sandbox de filesystem ou rede.",
		},
	}
}

func defaultIsolationProfiles() []IsolationProfile {
	now := time.Now().UnixMilli()
	return []IsolationProfile{
		{
			ID:                 "prof_worktree_standard",
			Name:               "Standard Worktree",
			Runtime:            "worktree-local",
			NetworkPolicy:      "restricted",
			ReadOnlyRoot:       false,
			GitProxyEnabled:    true,
			InjectVaultSecrets: false,
			CreatedAt:          now,
		},
		{
			ID:                 "prof_wsl_subsystem",
			Name:               "WSL2 Subsystem",
			Runtime:            "wsl",
			Image:              "Ubuntu",
			NetworkPolicy:      "restricted",
			ReadOnlyRoot:       false,
			GitProxyEnabled:    true,
			InjectVaultSecrets: true,
			CreatedAt:          now,
		},
		{
			ID:                 "prof_microvm_sandbox",
			Name:               "MicroVM Sandbox",
			Runtime:            "smolvm",
			Image:              "ghcr.io/smol-machines/base:latest",
			NetworkPolicy:      "loopback-only",
			ReadOnlyRoot:       true,
			GitProxyEnabled:    true,
			InjectVaultSecrets: true,
			CreatedAt:          now,
		},
	}
}

type IsolationStore struct {
	mu       sync.Mutex
	filePath string
	profiles []IsolationProfile
}

func NewIsolationStore(rootDir string) *IsolationStore {
	s := &IsolationStore{
		filePath: filepath.Join(filepath.Clean(rootDir), environmentsConfigFilename),
		profiles: defaultIsolationProfiles(),
	}
	s.loadLocked()
	return s
}

func (s *IsolationStore) loadLocked() {
	raw, _, err := readOrQuarantine(s.filePath)
	if err != nil || raw == nil {
		return
	}
	var loaded []IsolationProfile
	if err := json.Unmarshal(raw, &loaded); err != nil {
		_, _ = quarantineFile(s.filePath)
		return
	}
	if len(loaded) > 0 {
		s.profiles = loaded
	}
}

func (s *IsolationStore) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.filePath), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(s.profiles, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeDurable(s.filePath, data)
}

func (s *IsolationStore) ListProfiles() []IsolationProfile {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]IsolationProfile, len(s.profiles))
	copy(out, s.profiles)
	return out
}

func (s *IsolationStore) GetProfile(id string) (IsolationProfile, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.profiles {
		if p.ID == id {
			return p, true
		}
	}
	return IsolationProfile{}, false
}

func (s *IsolationStore) UpsertProfile(in IsolationProfile) (IsolationProfile, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return IsolationProfile{}, errors.New("profile name is required")
	}
	runtime := strings.TrimSpace(in.Runtime)
	if runtime == "" {
		runtime = "worktree-local"
	}
	if err := validateIsolationLimits(in.CPULimit, in.MemoryLimitMB, in.PidsLimit); err != nil {
		return IsolationProfile{}, err
	}
	if strings.TrimSpace(in.Runtime) == "docker" && !isolationImageRE.MatchString(strings.TrimSpace(in.Image)) {
		return IsolationProfile{}, isoErr(isoErrImage, "perfil docker precisa de uma imagem válida (ex: alpine:3)")
	}
	netPolicy := strings.TrimSpace(in.NetworkPolicy)
	if netPolicy != "loopback-only" && netPolicy != "restricted" && netPolicy != "host" {
		netPolicy = "restricted"
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if strings.TrimSpace(in.ID) == "" {
		buf := make([]byte, 4)
		_, _ = rand.Read(buf)
		in.ID = "prof_" + hex.EncodeToString(buf)
	}
	if in.CreatedAt == 0 {
		in.CreatedAt = time.Now().UnixMilli()
	}
	in.Name = name
	in.Runtime = runtime
	in.Image = strings.TrimSpace(in.Image)
	in.NetworkPolicy = netPolicy

	replaced := false
	for i := range s.profiles {
		if s.profiles[i].ID == in.ID {
			s.profiles[i] = in
			replaced = true
			break
		}
	}
	if !replaced {
		s.profiles = append(s.profiles, in)
	}
	if err := s.saveLocked(); err != nil {
		return IsolationProfile{}, err
	}
	return in, nil
}

var errProfileNotFound = errors.New("profile not found")

func (s *IsolationStore) DeleteProfile(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]IsolationProfile, 0, len(s.profiles))
	found := false
	for _, p := range s.profiles {
		if p.ID == id {
			found = true
			continue
		}
		next = append(next, p)
	}
	if !found {
		return errProfileNotFound
	}
	if len(next) == 0 {
		next = defaultIsolationProfiles()
	}
	s.profiles = next
	return s.saveLocked()
}
