package deploy

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// fakeConductor answers the supervisor's poll and keeps what it was told.
type fakeConductor struct {
	mu      sync.Mutex
	enabled bool
	down    bool
	reports []supervisorReport
}

type supervisorReport struct {
	State    string `json:"state"`
	Error    string `json:"error"`
	OwnModel bool   `json:"own_model"`
}

func (f *fakeConductor) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down {
		http.Error(w, "down", http.StatusServiceUnavailable)
		return
	}
	var in supervisorReport
	if r.URL.Path != "/memory-llm/engine" || r.Header.Get("Authorization") != "Bearer llm-token" ||
		json.NewDecoder(r.Body).Decode(&in) != nil {
		http.Error(w, "no", http.StatusUnauthorized)
		return
	}
	f.reports = append(f.reports, in)
	_ = json.NewEncoder(w).Encode(map[string]bool{"enabled": f.enabled})
}

func (f *fakeConductor) set(enabled, down bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.enabled, f.down = enabled, down
}

func (f *fakeConductor) last() supervisorReport {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.reports) == 0 {
		return supervisorReport{}
	}
	return f.reports[len(f.reports)-1]
}

// A stand-in for hindsight-api: it answers /health, or fails the way the real one does when
// its database is missing. It records the environment it was started with.
const fakeEngine = `#!/usr/bin/env python3
import http.server, json, os, sys
json.dump(dict(os.environ), open(os.environ["ENGINE_ENV"], "w"))
if os.path.exists(os.environ["ENGINE_ENV"] + ".break"):
    print("""Traceback (most recent call last):
sqlalchemy.exc.OperationalError: (psycopg2.OperationalError) postgresql://podium:hunter2@pg/x failed: FATAL:  database "podium_memory" does not exist
(Background on this error at: https://sqlalche.me/e/20/e3q8)

The above exception was the direct cause of the following exception:

  | RuntimeError: Database migration failed
ERROR:    Application startup failed. Exiting.""")
    sys.exit(3)
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(os.environ["HINDSIGHT_API_PORT"])), H).serve_forever()
`

type supervised struct {
	cmd     *exec.Cmd
	dir     string
	engine  string // the engine's environment, once it has started
	health  string
	stopped chan error
}

func supervise(t *testing.T, extra ...string) *supervised {
	t.Helper()
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3")
	}
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "hindsight-api"), []byte(fakeEngine), 0o755))
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	port := l.Addr().(*net.TCPAddr).Port
	require.NoError(t, l.Close())

	s := &supervised{
		dir: dir, engine: filepath.Join(dir, "env.json"), stopped: make(chan error, 1),
		health: fmt.Sprintf("http://127.0.0.1:%d/health", port),
	}
	s.cmd = exec.Command(python, "-u", "memory-supervisor.py")
	s.cmd.Env = append([]string{
		"PATH=" + dir + ":" + os.Getenv("PATH"), "TMPDIR=" + dir, "ENGINE_ENV=" + s.engine,
		fmt.Sprintf("HINDSIGHT_API_PORT=%d", port),
	}, extra...)
	out := &strings.Builder{}
	s.cmd.Stdout, s.cmd.Stderr = out, out
	require.NoError(t, s.cmd.Start())
	go func() { s.stopped <- s.cmd.Wait() }()
	t.Cleanup(func() {
		_ = s.cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-s.stopped:
		case <-time.After(10 * time.Second):
			_ = s.cmd.Process.Kill()
		}
		if t.Failed() {
			t.Log(out.String())
		}
	})
	return s
}

func (s *supervised) up() bool {
	res, err := http.Get(s.health)
	if err != nil {
		return false
	}
	_ = res.Body.Close()
	return res.StatusCode == http.StatusOK
}

func (s *supervised) stateFile() string {
	raw, _ := os.ReadFile(filepath.Join(s.dir, "memory-engine"))
	return string(raw)
}

func (s *supervised) engineEnv(t *testing.T) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(s.engine)
	require.NoError(t, err)
	env := map[string]string{}
	require.NoError(t, json.Unmarshal(raw, &env))
	return env
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	require.Eventually(t, ok, 20*time.Second, 50*time.Millisecond, what)
}

func TestTheSupervisorRunsTheEngineOnlyWhileMemoryIsOn(t *testing.T) {
	t.Parallel()
	f := &fakeConductor{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	s := supervise(t, "MEMORY_CONDUCTOR_URL="+srv.URL, "MEMORY_CONDUCTOR_TOKEN=llm-token")

	eventually(t, "it reports off", func() bool { return f.last().State == "off" })
	eventually(t, "off is what the health check reads", func() bool { return s.stateFile() == "off" })
	require.False(t, s.up(), "nothing asked for the engine yet")
	require.False(t, f.last().OwnModel)

	f.set(true, false)
	eventually(t, "the engine to be reported running", func() bool { return f.last().State == "running" })
	require.True(t, s.up())
	env := s.engineEnv(t)
	require.Equal(t, srv.URL+"/memory-llm/v1", env["HINDSIGHT_API_LLM_BASE_URL"],
		"with no model of its own, extraction goes through the conductor")
	require.Equal(t, "llm-token", env["HINDSIGHT_API_LLM_API_KEY"])

	// A conductor that stops answering says nothing about whether memory is on.
	f.set(false, true)
	time.Sleep(5 * time.Second)
	require.True(t, s.up(), "a conductor restarting must not stop the engine")

	f.set(false, false)
	eventually(t, "the engine to stop", func() bool { return f.last().State == "off" && !s.up() })
}

func TestTheSupervisorSaysWhyTheEngineWillNotStartAndRecovers(t *testing.T) {
	t.Parallel()
	f := &fakeConductor{enabled: true}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	s := supervise(t, "MEMORY_CONDUCTOR_URL="+srv.URL, "MEMORY_CONDUCTOR_TOKEN=llm-token",
		"HINDSIGHT_API_LLM_PROVIDER=ollama")
	require.NoError(t, os.WriteFile(s.engine+".break", nil, 0o600))

	eventually(t, "the failure to be reported", func() bool { return f.last().Error != "" })
	got := f.last()
	require.Contains(t, got.Error, `database "podium_memory" does not exist`)
	require.NotContains(t, got.Error, "hunter2", "the message is shown in the web UI")
	require.True(t, got.OwnModel, "a provider was configured, so the model is not the Memory page's")

	require.NoError(t, os.Remove(s.engine+".break"))
	eventually(t, "the engine to recover", func() bool { return f.last().State == "running" })
	require.Empty(t, f.last().Error)
}

func TestTheSupervisorTakesTheEngineWithIt(t *testing.T) {
	t.Parallel()
	f := &fakeConductor{enabled: true}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	// Configured by hand: only the extraction address names the conductor.
	s := supervise(t, "HINDSIGHT_API_LLM_PROVIDER=openai",
		"HINDSIGHT_API_LLM_BASE_URL="+srv.URL+"/memory-llm/v1", "HINDSIGHT_API_LLM_API_KEY=llm-token")
	eventually(t, "the engine to run", func() bool { return f.last().State == "running" })
	require.False(t, f.last().OwnModel)

	require.NoError(t, s.cmd.Process.Signal(syscall.SIGTERM))
	eventually(t, "the engine to go", func() bool { return !s.up() })
	require.Equal(t, "off", f.last().State, "it says so before it goes, so no turn is offered a dead memory")
}

func TestWithoutAConductorTheEngineIsAlwaysOn(t *testing.T) {
	t.Parallel()
	s := supervise(t, "MEMORY_CONDUCTOR_URL=http://agent:8090", "MEMORY_CONDUCTOR_TOKEN=",
		"HINDSIGHT_API_LLM_PROVIDER=anthropic", "HINDSIGHT_API_LLM_API_KEY=own-key")
	eventually(t, "the engine to run", s.up)
	require.NotEqual(t, "off", s.stateFile())
	require.Equal(t, "own-key", s.engineEnv(t)["HINDSIGHT_API_LLM_API_KEY"])
}
