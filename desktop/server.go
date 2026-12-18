package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxLogBytes = 5 * 1024 * 1024

type ServerLayout struct {
	NodeBin    string
	AppDir     string
	Entrypoint string
}

// ResolveServerLayout locates the bundled Node 24 runtime and server bundle
// relative to the launcher binary (macOS .app/Contents/Resources or Windows exe dir),
// with env overrides for local development and tests.
func ResolveServerLayout() (ServerLayout, error) {
	nodeName := "node"
	if runtime.GOOS == "windows" {
		nodeName = "node.exe"
	}

	var searchRoots []string
	if envApp := strings.TrimSpace(os.Getenv("HEINOTE_APP_DIR")); envApp != "" {
		searchRoots = append(searchRoots, filepath.Dir(envApp))
	}
	if exe, err := os.Executable(); err == nil {
		if realExe, err := filepath.EvalSymlinks(exe); err == nil {
			exe = realExe
		}
		exeDir := filepath.Dir(exe)
		// macOS .app layout: HeiNote.app/Contents/MacOS/HeiNote -> ../Resources
		searchRoots = append(searchRoots, filepath.Join(exeDir, "..", "Resources"))
		// Windows / portable layout: <dir>/HeiNote.exe -> <dir>
		searchRoots = append(searchRoots, exeDir)
	}
	if wd, err := os.Getwd(); err == nil {
		searchRoots = append(searchRoots, wd)
	}

	var nodeBin string
	if envNode := strings.TrimSpace(os.Getenv("HEINOTE_NODE_BIN")); envNode != "" && fileExists(envNode) {
		nodeBin = envNode
	}
	var appDir string
	if envApp := strings.TrimSpace(os.Getenv("HEINOTE_APP_DIR")); envApp != "" && fileExists(filepath.Join(envApp, "server", "index.mjs")) {
		appDir = envApp
	}

	for _, root := range searchRoots {
		if nodeBin == "" {
			candidate := filepath.Join(root, "runtime", nodeName)
			if fileExists(candidate) {
				nodeBin = candidate
			}
		}
		if appDir == "" {
			candidate := filepath.Join(root, "app")
			if fileExists(filepath.Join(candidate, "server", "index.mjs")) {
				appDir = candidate
			}
		}
	}

	if nodeBin == "" {
		if found, err := exec.LookPath(nodeName); err == nil {
			nodeBin = found
		}
	}
	if nodeBin == "" {
		return ServerLayout{}, fmt.Errorf("未找到内置 Node 24 运行时 (%s)", nodeName)
	}
	if appDir == "" {
		return ServerLayout{}, fmt.Errorf("未找到小黑笔记服务端程序 (app/server/index.mjs)")
	}
	return ServerLayout{
		NodeBin:    nodeBin,
		AppDir:     appDir,
		Entrypoint: filepath.Join(appDir, "server", "index.mjs"),
	}, nil
}

type ServerManager struct {
	mu            sync.Mutex
	baseDir       string
	layout        ServerLayout
	cmd           *exec.Cmd
	stdin         io.WriteCloser
	logFile       *os.File
	port          int
	desktopSecret string
	controlURL    string
	running       bool
	lastErr       string
	stopping      bool
	onCrash       func(err error)
}

func NewServerManager(baseDir string, layout ServerLayout, onCrash func(err error)) *ServerManager {
	return &ServerManager{
		baseDir: baseDir,
		layout:  layout,
		onCrash: onCrash,
	}
}

func (m *ServerManager) Status() (running bool, port int, lastErr string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.running, m.port, m.lastErr
}

func (m *ServerManager) AppDir() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.layout.AppDir
}

func (m *ServerManager) SetAppDir(appDir string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.layout.AppDir = appDir
	m.layout.Entrypoint = filepath.Join(appDir, "server", "index.mjs")
}

func (m *ServerManager) SetControlURL(url string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.controlURL = strings.TrimSpace(url)
}

func (m *ServerManager) DesktopSecret() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.desktopSecret
}

func openRotatingLog(path string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	if info, err := os.Stat(path); err == nil && info.Size() >= maxLogBytes {
		_ = os.Remove(path + ".1")
		_ = os.Rename(path, path+".1")
	}
	return os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
}

func (m *ServerManager) Start(cfg Config) (int, error) {
	m.mu.Lock()
	if m.running {
		port := m.port
		m.mu.Unlock()
		return port, nil
	}
	m.mu.Unlock()

	cfg = NormalizeConfig(cfg)
	port, err := FindAvailablePort(cfg.Host, cfg.Port)
	if err != nil {
		m.setError(err)
		return 0, err
	}
	dataDir := ResolveDataDir(m.baseDir, cfg)
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		m.setError(err)
		return 0, err
	}
	logFile, err := openRotatingLog(logFilePath(m.baseDir))
	if err != nil {
		m.setError(err)
		return 0, err
	}
	_, _ = fmt.Fprintf(logFile, "\n--- HeiNote desktop %s starting on %s:%d (%s) ---\n", Version, cfg.Host, port, time.Now().Format(time.RFC3339))

	cmd := exec.Command(m.layout.NodeBin, m.layout.Entrypoint)
	cmd.Dir = m.layout.AppDir
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	hideConsoleWindow(cmd)

	desktopSecret, err := generateDesktopSecret()
	if err != nil {
		_ = logFile.Close()
		m.setError(err)
		return 0, err
	}

	env := append([]string{}, os.Environ()...)
	env = setEnv(env, "NODE_ENV", "production")
	env = setEnv(env, "HOST", cfg.Host)
	env = setEnv(env, "PORT", strconv.Itoa(port))
	env = setEnv(env, "DATA_DIR", dataDir)
	env = setEnv(env, "REGISTRATION_OPEN", strconv.FormatBool(cfg.RegistrationOpen))
	env = setEnv(env, "HEINOTE_EXIT_ON_STDIN_EOF", "1")
	env = setEnv(env, "HEINOTE_DESKTOP_MODE", "1")
	env = setEnv(env, "HEINOTE_DESKTOP_SECRET", desktopSecret)
	m.mu.Lock()
	controlURL := m.controlURL
	m.mu.Unlock()
	if controlURL != "" {
		env = setEnv(env, "HEINOTE_DESKTOP_CONTROL_URL", controlURL)
	} else {
		env = unsetEnv(env, "HEINOTE_DESKTOP_CONTROL_URL")
	}
	if cfg.PublicURL != "" {
		env = setEnv(env, "PUBLIC_URL", cfg.PublicURL)
	} else if cfg.PreferredIP != "" {
		env = setEnv(env, "PUBLIC_URL", FormatHTTPOrigin(cfg.PreferredIP, port))
	} else {
		env = unsetEnv(env, "PUBLIC_URL")
	}
	if strings.TrimSpace(getEnv(env, "CLI_LOCAL_BIN_DIR")) == "" {
		env = setEnv(env, "CLI_LOCAL_BIN_DIR", filepath.Join(m.layout.AppDir, "cli"))
	}
	env = ApplyServerProxyEnv(env, cfg.ProxyURL)
	cmd.Env = env

	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = logFile.Close()
		m.setError(err)
		return 0, err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = logFile.Close()
		m.setError(err)
		return 0, fmt.Errorf("启动服务进程失败: %w", err)
	}

	exitCh := make(chan error, 1)
	go func() {
		exitCh <- cmd.Wait()
	}()

	// The first start after a storage migration may need to compress and
	// VACUUM a large vault. Give that one-time startup room instead of
	// rolling back a healthy update. This matches the update runner's wait.
	if err := waitForHealth(port, 300*time.Second, exitCh); err != nil {
		_ = stdin.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = logFile.Close()
		m.setError(err)
		return 0, err
	}

	m.mu.Lock()
	m.cmd = cmd
	m.stdin = stdin
	m.logFile = logFile
	m.port = port
	m.desktopSecret = desktopSecret
	m.running = true
	m.stopping = false
	m.lastErr = ""
	m.mu.Unlock()

	go func() {
		waitErr := <-exitCh
		m.mu.Lock()
		wasStopping := m.stopping
		if m.cmd == cmd {
			m.running = false
			m.cmd = nil
			m.stdin = nil
			m.desktopSecret = ""
			if m.logFile != nil {
				_ = m.logFile.Close()
				m.logFile = nil
			}
			if !wasStopping {
				if waitErr != nil {
					m.lastErr = waitErr.Error()
				} else {
					m.lastErr = "服务进程意外退出"
				}
			}
		}
		crashCb := m.onCrash
		m.mu.Unlock()
		if !wasStopping && crashCb != nil {
			if waitErr == nil {
				waitErr = errors.New("服务进程意外退出")
			}
			crashCb(waitErr)
		}
	}()

	return port, nil
}

func (m *ServerManager) Stop() {
	m.mu.Lock()
	cmd := m.cmd
	stdin := m.stdin
	if cmd == nil {
		m.mu.Unlock()
		return
	}
	m.stopping = true
	m.mu.Unlock()

	// Closing stdin triggers a clean server.close() + SQLite checkpoint on both
	// Windows and macOS without relying on POSIX signals.
	if stdin != nil {
		_ = stdin.Close()
	}
	requestGracefulStop(cmd)

	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		m.mu.Lock()
		stillSame := m.cmd == cmd && m.running
		m.mu.Unlock()
		if !stillSame {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	RemoveRuntimeState(m.baseDir)
}

func (m *ServerManager) Restart(cfg Config) (int, error) {
	m.Stop()
	return m.Start(cfg)
}

// SwitchAppAndRestart stops the running server, backs up SQLite, activates nextAppDir,
// and starts it. If the new version fails health checks, it automatically rolls back
// to prevAppDir and restores service.
func (m *ServerManager) SwitchAppAndRestart(cfg Config, nextAppDir, targetVersion string) (int, error) {
	prevAppDir := m.AppDir()
	m.Stop()
	_ = BackupSQLiteFromDir(m.baseDir, ResolveDataDir(m.baseDir, cfg), targetVersion)

	m.SetAppDir(nextAppDir)
	port, err := m.Start(cfg)
	if err == nil {
		return port, nil
	}

	// Automatic rollback to the previous working version.
	m.SetAppDir(prevAppDir)
	_, rollbackErr := m.Start(cfg)
	if rollbackErr != nil {
		return 0, fmt.Errorf("新版本启动失败 (%v)，回滚也失败 (%v)", err, rollbackErr)
	}
	return 0, fmt.Errorf("新版本健康检查失败，已自动回滚到上一版本: %w", err)
}

func generateDesktopSecret() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate desktop secret: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

// BuildDesktopEnterURL builds the browser navigation URL carrying a single-use
// desktop entry ticket so the browser lands signed in or in first-run name setup.
func BuildDesktopEnterURL(baseURL, ticket string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" || strings.TrimSpace(ticket) == "" {
		return trimmed
	}
	return trimmed + "/api/auth/desktop/enter?ticket=" + url.QueryEscape(strings.TrimSpace(ticket))
}

// MintLaunchTicket exchanges the in-memory desktop secret over loopback for a
// short-lived single-use browser entry ticket landing on "/".
func (m *ServerManager) MintLaunchTicket() (string, error) {
	return m.MintLaunchTicketFor("")
}

// MintLaunchTicketFor exchanges the in-memory desktop secret over loopback for
// a short-lived single-use browser entry ticket redirecting to nextPath.
func (m *ServerManager) MintLaunchTicketFor(nextPath string) (string, error) {
	m.mu.Lock()
	running := m.running
	port := m.port
	secret := m.desktopSecret
	m.mu.Unlock()
	if !running || port <= 0 || secret == "" {
		return "", errors.New("desktop server not ready")
	}

	endpoint := fmt.Sprintf("http://127.0.0.1:%d/api/auth/desktop/ticket", port)
	var body io.Reader
	if trimmedNext := strings.TrimSpace(nextPath); trimmedNext != "" {
		raw, _ := json.Marshal(map[string]string{"next": trimmedNext})
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, body)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Desktop-Secret", secret)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	// Explicitly bypass any system HTTP proxy when talking to loopback.
	client := &http.Client{
		Timeout:   3 * time.Second,
		Transport: &http.Transport{Proxy: nil},
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("mint launch ticket failed: HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Ticket string `json:"ticket"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&payload); err != nil {
		return "", err
	}
	if strings.TrimSpace(payload.Ticket) == "" {
		return "", errors.New("empty launch ticket")
	}
	return strings.TrimSpace(payload.Ticket), nil
}

// NavigateExistingWindow asks the local desktop backend over loopback to push
// an in-place route transition to connected local desktop WebSocket clients.
func (m *ServerManager) NavigateExistingWindow(nextPath string) (int, error) {
	m.mu.Lock()
	running := m.running
	port := m.port
	secret := m.desktopSecret
	m.mu.Unlock()
	if !running || port <= 0 || secret == "" {
		return 0, errors.New("desktop server not ready")
	}

	endpoint := fmt.Sprintf("http://127.0.0.1:%d/api/auth/desktop/navigate", port)
	raw, err := json.Marshal(map[string]string{"path": strings.TrimSpace(nextPath)})
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return 0, err
	}
	req.Header.Set("X-Desktop-Secret", secret)
	req.Header.Set("Content-Type", "application/json")

	client := &http.Client{
		Timeout:   2 * time.Second,
		Transport: &http.Transport{Proxy: nil},
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("navigate existing window failed: HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Delivered int `json:"delivered"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&payload); err != nil {
		return 0, err
	}
	return payload.Delivered, nil
}

func (m *ServerManager) setError(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.lastErr = err.Error()
	}
}

func waitForHealth(port int, timeout time.Duration, exitCh <-chan error) error {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	healthURL := fmt.Sprintf("http://127.0.0.1:%d/api/health", port)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case err := <-exitCh:
			if err != nil {
				return fmt.Errorf("服务启动后立即退出: %w", err)
			}
			return errors.New("服务启动后意外退出")
		default:
		}
		resp, err := client.Get(healthURL)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	return fmt.Errorf("等待服务就绪超时 (:%d)", port)
}

func getEnv(env []string, key string) string {
	prefix := key + "="
	for _, entry := range env {
		if (runtime.GOOS == "windows" && strings.EqualFold(entry[:min(len(entry), len(prefix))], prefix)) || strings.HasPrefix(entry, prefix) {
			return entry[len(prefix):]
		}
	}
	return ""
}

func setEnv(env []string, key, value string) []string {
	prefix := key + "="
	for i, entry := range env {
		if strings.EqualFold(entry[:min(len(entry), len(prefix))], prefix) && runtime.GOOS == "windows" || strings.HasPrefix(entry, prefix) {
			env[i] = prefix + value
			return env
		}
	}
	return append(env, prefix+value)
}

func unsetEnv(env []string, key string) []string {
	prefix := key + "="
	out := env[:0]
	for _, entry := range env {
		if strings.EqualFold(entry[:min(len(entry), len(prefix))], prefix) && runtime.GOOS == "windows" || strings.HasPrefix(entry, prefix) {
			continue
		}
		out = append(out, entry)
	}
	return out
}
