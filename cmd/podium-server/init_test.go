package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/server"
)

// requiredByCompose is every variable the compose files interpolate with `:?`, which makes
// `docker compose up` fail outright when it has no value. `init` prints "Next: docker compose
// up" as its last line, so anything in here that init does not mint is a fresh clone that
// cannot start — which is exactly what PODIUM_AGENT_TOKEN was.
//
// TS_AUTHKEY and PODIUM_NODE_TS_AUTHKEY are deliberately absent: they are Tailscale's keys,
// only the operator can produce them, and init writes them empty and says so.
var requiredByCompose = map[string][]string{
	server.TransportLocal: {
		"PODIUM_PG_PASSWORD",
		"PODIUM_LOCAL_TOKEN",
		"PODIUM_S3_SECRET_KEY",
		"PODIUM_AGENT_TOKEN",
		"PODIUM_AGENT_API_TOKEN",
	},
	server.TransportTailnet: {
		"PODIUM_PG_PASSWORD",
		"PODIUM_S3_SECRET_KEY",
		"PODIUM_AGENT_TOKEN",
		"PODIUM_TAILNET",
	},
	hostNetworkTransport: {
		"PODIUM_PG_PASSWORD",
		"PODIUM_LOCAL_TOKEN",
		"PODIUM_S3_SECRET_KEY",
		"PODIUM_AGENT_TOKEN",
		"PODIUM_AGENT_API_TOKEN",
	},
}

// requiredForMemory is what the shared memory cannot be switched on without, in every
// deployment. Compose starts with them empty, so nothing but this says they are missing.
var requiredForMemory = []string{"PODIUM_AGENT_MEMORY_API_KEY", "PODIUM_AGENT_MEMORY_LLM_TOKEN"}

func TestInitMintsEveryValueComposeRefusesToStartWithout(t *testing.T) {
	for transport, required := range requiredByCompose {
		t.Run(transport, func(t *testing.T) {
			env := parseEnv(t, renderEnv(initSecrets{
				Transport:      transport,
				Tailnet:        "tail0a1b2c",
				PGPassword:     "pg",
				LocalToken:     "dev",
				S3SecretKey:    "s3",
				AgentToken:     "agent",
				AgentAPIToken:  "agent-api",
				MemoryAPIKey:   "memory",
				MemoryLLMToken: "memory-llm",
			}))
			for _, name := range required {
				require.NotEmpty(t, env[name],
					"%s is required by docker-compose with :? — `podium-server init` must mint it, "+
						"or the `docker compose up` that init tells you to run next fails", name)
			}
			for _, name := range requiredForMemory {
				require.NotEmpty(t, env[name], "without %s memory cannot be switched on in the web UI", name)
			}
		})
	}
}

// TestInitLeavesTailscaleKeysEmpty guards the other half: a value only the operator can
// supply must be present and blank, not absent, so there is a line to fill in.
func TestInitLeavesTailscaleKeysEmpty(t *testing.T) {
	body := renderEnv(initSecrets{Transport: server.TransportTailnet, Tailnet: "tail0a1b2c"})
	for _, name := range []string{"TS_AUTHKEY", "PODIUM_NODE_TS_AUTHKEY", "PODIUM_NODE_ENROLL_TOKEN"} {
		require.Contains(t, body, name+"=\n", "%s should be present and empty to be filled in", name)
	}
}

// TestInitConfiguresTheCLI guards the reason the quickstart can say "source this file and
// you are done". The CLI needs an address and a token: the address is written here, and the
// token is PODIUM_LOCAL_TOKEN, which the CLI reads directly. Writing a second copy under
// PODIUM_TOKEN would only create a pair that can drift apart.
func TestInitConfiguresTheCLI(t *testing.T) {
	env := parseEnv(t, renderEnv(initSecrets{
		Transport: server.TransportLocal, PGPassword: "pg", LocalToken: "dev",
		S3SecretKey: "s3", AgentToken: "agent", AgentAPIToken: "agent-api",
	}))
	require.NotEmpty(t, env["PODIUM_SERVER"])
	require.NotEmpty(t, env["PODIUM_LOCAL_TOKEN"])
	require.NotContains(t, env, "PODIUM_TOKEN", "the CLI reads PODIUM_LOCAL_TOKEN; one secret, one line")
}

// TestInitHostNetworkUsesTheLocalTransport is the naming trap: --transport host is
// Docker's network_mode, not PODIUM_TRANSPORT=host (which borrows tailscaled). A VPN
// does not name the caller, so the shared token is still the credential, and
// PODIUM_SERVER is left blank for the operator's address on that network.
func TestInitHostNetworkUsesTheLocalTransport(t *testing.T) {
	body := renderEnv(initSecrets{
		Transport: hostNetworkTransport, PGPassword: "pg", LocalToken: "dev",
		S3SecretKey: "s3", AgentToken: "agent", AgentAPIToken: "agent-api",
	})
	env := parseEnv(t, body)
	require.Equal(t, server.TransportLocal, env["PODIUM_TRANSPORT"],
		"--transport host must not write PODIUM_TRANSPORT=host; that value talks to tailscaled")
	require.Equal(t, "true", env["PODIUM_LOCAL_ALLOW_UNSAFE_LISTEN"])
	require.Equal(t, "0.0.0.0:8080", env["PODIUM_LOCAL_LISTEN"])
	require.Equal(t, "dev", env["PODIUM_LOCAL_TOKEN"])
	require.Contains(t, body, "PODIUM_SERVER=\n",
		"PODIUM_SERVER should be present and empty so there is a line to fill in")
	require.Empty(t, env["PODIUM_SERVER"])
}

// TestInitCommandWritesUsableCredentials runs the command itself, because the bug this
// guards was in the generation loop rather than in the rendering: renderEnv would have
// happily written PODIUM_AGENT_TOKEN= with nothing after it.
func TestInitCommandWritesUsableCredentials(t *testing.T) {
	dir := t.TempDir()
	cmd := newInitCommand()
	cmd.SetArgs([]string{"--dir", dir})
	cmd.SetErr(io.Discard)
	cmd.SetOut(io.Discard)
	require.NoError(t, cmd.Execute())

	raw, err := os.ReadFile(filepath.Join(dir, ".env"))
	require.NoError(t, err)
	env := parseEnv(t, string(raw))

	for _, name := range requiredByCompose[hostNetworkTransport] {
		require.NotEmpty(t, env[name], "%s was written with no value", name)
	}
	for _, name := range requiredForMemory {
		require.NotEmpty(t, env[name], "%s was written with no value", name)
	}
	require.NotEqual(t, env["PODIUM_AGENT_MEMORY_API_KEY"], env["PODIUM_AGENT_MEMORY_LLM_TOKEN"],
		"the conductor refuses to start when these two are equal")
	// Distinct values, not one secret reused: they guard different things.
	require.NotEqual(t, env["PODIUM_LOCAL_TOKEN"], env["PODIUM_AGENT_TOKEN"])
	require.NotEqual(t, env["PODIUM_LOCAL_TOKEN"], env["PODIUM_AGENT_API_TOKEN"])
	require.NotEqual(t, env["PODIUM_AGENT_TOKEN"], env["PODIUM_AGENT_API_TOKEN"])
	require.Equal(t, server.TransportLocal, env["PODIUM_TRANSPORT"])
	require.Empty(t, env["PODIUM_SERVER"], "PODIUM_SERVER is this machine's address on the network; init cannot guess it")
}

func parseEnv(t *testing.T, body string) map[string]string {
	t.Helper()
	env := map[string]string{}
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		name, value, ok := strings.Cut(line, "=")
		require.True(t, ok, "not a variable assignment: %q", line)
		env[name] = value
	}
	return env
}
