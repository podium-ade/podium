package deploy_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A stack started on new binaries and an old runtime answers every chat with the old prompt and
// tools, and looks healthy. run-host.sh says so, and starts it all the same.
func TestRunHostWarnsOfARuntimeOlderThanItsSource(t *testing.T) {
	agent := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer agent.Close()
	script, err := os.ReadFile("run-host.sh")
	require.NoError(t, err)

	root := t.TempDir()
	write := func(name, body string, mode os.FileMode, age time.Duration) {
		t.Helper()
		p := filepath.Join(root, name)
		require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o755))
		require.NoError(t, os.WriteFile(p, []byte(body), mode))
		at := time.Now().Add(-age)
		require.NoError(t, os.Chtimes(p, at, at))
	}
	write("deploy/run-host.sh", string(script), 0o755, 0)
	write("deploy/.env", "PODIUM_LOCAL_TOKEN=a\nPODIUM_AGENT_API_TOKEN=b\nPODIUM_AGENT_TOKEN=c\n"+
		"PODIUM_AGENT_HOST_RUNTIME=auto\nPODIUM_AGENT_URL="+agent.URL+"\n", 0o600, 0)
	write("examples/agent/profile.yaml", "", 0o644, 0)
	write("bin/podium-agent", "#!/bin/sh\n", 0o755, 0)
	write("agent/runtime/package.json", "{}", 0o644, 3*time.Hour)
	write("agent/runtime/src/prompt.ts", "", 0o644, 3*time.Hour)
	write("agent/runtime/dist/main.js", "", 0o644, 2*time.Hour)

	run := func(action string) string {
		t.Helper()
		cmd := exec.Command(filepath.Join(root, "deploy/run-host.sh"), action, "agent")
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + root}
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, "%s", out)
		return string(out)
	}
	assert.NotContains(t, run("status"), "WARNING", "built after its source")
	write("agent/runtime/src/prompt.test.ts", "", 0o644, 0)
	assert.NotContains(t, run("status"), "WARNING", "a test is not in the build")

	write("agent/runtime/src/prompt.ts", "", 0o644, time.Hour)
	for _, action := range []string{"status", "up"} {
		out := run(action)
		assert.Contains(t, out, "older than its source (src/prompt.ts changed since)", action)
		assert.Contains(t, out, "agent-runtime-dist", action)
	}
	assert.Contains(t, run("up"), "agent ready", "it only warns")

	require.NoError(t, os.RemoveAll(filepath.Join(root, "agent/runtime/src")))
	assert.NotContains(t, run("status"), "WARNING", "a runtime installed without its source")
}
