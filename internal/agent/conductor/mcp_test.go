package conductor

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/mcp"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
	"github.com/podium-ade/podium/pkg/spec"
)

func registered(name string, enabled bool, version int32) mcp.Server {
	return mcp.Server{
		Name:               name,
		URL:                "https://mcp." + name + ".example/mcp",
		Enabled:            enabled,
		TokenSecretVersion: version,
	}
}

// The brief names the server and the variable; the task spec carries the secret that fills
// it. Neither carries the token, exactly as memory and the model credentials do not.
func TestATurnsMCPServersAreNamedInTheBriefAndCredentialedOnTheSpec(t *testing.T) {
	playbook := profiles.Playbook{MCPServers: []string{"linear", "wiki"}}
	c := skillsConductor(t, "", playbook)
	playbook = c.profiles.Current().Playbooks["coder"]
	servers := []mcp.Server{registered("linear", true, 3), registered("wiki", true, 0)}

	choice := c.profiles.Current().Resolve(playbook, profiles.Override{})
	b := c.brief(t.Context(), store.Session{ID: "sess_1"}, playbookJob(playbook), "turn_1",
		InboundEvent{SourceKind: SourceChat, Ref: "chat_1", Text: "go"}, nil, nil, servers, choice)

	require.Len(t, b.Playbook.MCPServers, 2)
	assert.Equal(t, "linear", b.Playbook.MCPServers[0].Name)
	assert.Equal(t, "https://mcp.linear.example/mcp", b.Playbook.MCPServers[0].URL)
	assert.Equal(t, mcp.TokenEnv("linear"), b.Playbook.MCPServers[0].TokenEnv)
	// A server with no stored credential promises no variable: a brief naming one the
	// container does not have is a turn that fails on its harness config.
	assert.Empty(t, b.Playbook.MCPServers[1].TokenEnv)

	encoded, err := b.Encode()
	require.NoError(t, err)
	assert.NotContains(t, encoded, "token")

	sp := c.taskSpec(chatSource{}, playbook, "encoded-brief", InboundEvent{}, nil, servers, choice, "", "")
	assert.Contains(t, sp.Secrets, spec.SecretRef{
		Name:   mcp.TokenSecret("linear"),
		Target: spec.SecretTargetEnv,
		Key:    mcp.TokenEnv("linear"),
	})
	for _, ref := range sp.Secrets {
		assert.NotEqual(t, mcp.TokenSecret("wiki"), ref.Name)
	}
}

// A playbook that names none gets none: nothing in the brief, and no MCP secret on the spec.
func TestAPlaybookWithNoMCPServersGetsNone(t *testing.T) {
	c := skillsConductor(t, "", profiles.Playbook{})
	playbook := c.profiles.Current().Playbooks["coder"]
	choice := c.profiles.Current().Resolve(playbook, profiles.Override{})

	b := c.brief(t.Context(), store.Session{ID: "sess_1"}, playbookJob(playbook), "turn_1",
		InboundEvent{SourceKind: SourceChat, Ref: "chat_1", Text: "go"}, nil, nil, nil, choice)
	assert.Nil(t, b.Playbook.MCPServers)

	sp := c.taskSpec(chatSource{}, playbook, "encoded-brief", InboundEvent{}, nil, nil, choice, "", "")
	for _, ref := range sp.Secrets {
		assert.NotContains(t, ref.Name, mcp.SecretPrefix)
	}
}

// The playbook's order is the brief's order, whatever order the registry came back in.
func TestTheResolvedServersFollowThePlaybooksOrder(t *testing.T) {
	playbook := profiles.Playbook{MCPServers: []string{"wiki", "linear"}}
	got, unavailable, err := resolveMCPServers("", playbook.MCPServers, []mcp.Server{
		registered("linear", true, 1), registered("wiki", true, 1),
	})
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, got, 2)
	assert.Equal(t, "wiki", got[0].Name)
	assert.Equal(t, "linear", got[1].Name)
}

// A name that does not resolve does not fail the turn. It is carried as unavailable, with a
// reason the agent can repeat, and the servers that did resolve are still handed over.
func TestAnUnknownOrDisabledServerIsUnavailable(t *testing.T) {
	rows := []mcp.Server{registered("linear", false, 1), registered("wiki", true, 1)}

	got, unavailable, err := resolveMCPServers("", []string{"linear", "notion", "wiki"}, rows)
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, "wiki", got[0].Name)
	assert.Equal(t, []mcpUnavailable{
		{Name: "linear", Gap: mcpSharedOff},
		{Name: "notion", Gap: mcpUnregistered},
	}, unavailable)
}

// A playbook that names a server this turn cannot have fails; the assistant runs without it.
// The failure is written for the person, and the operator's log keeps the technical reasons.
func TestAPlaybookIsStrictAboutItsServersAndTheAssistantIsNot(t *testing.T) {
	unavailable := []mcpUnavailable{
		{Name: "gmail", Gap: mcpNotConnected},
		{Name: "notion", Gap: mcpUnregistered},
	}

	err := requireMCPServers(playbookJob(profiles.Playbook{Name: "coder"}), "Acme AI", unavailable)
	require.Error(t, err)
	var pfe *PersonFacingError
	require.ErrorAs(t, err, &pfe)
	assert.ErrorIs(t, err, ErrDelegationFailed, "a delegation it stops failed before it started")
	assert.Equal(t, "You haven't connected gmail yet. Connect it in Acme AI, then ask again.\n"+
		"notion isn't set up in Acme AI yet. Ask an admin to add it.", err.Error())
	assert.Contains(t, pfe.Detail, `the MCP server "gmail" is unavailable`)
	assert.Contains(t, pfe.Detail, `the MCP server "notion" is unavailable`)
	assert.Equal(t, pfe.Detail, pfe.LogValue().String(), "a log line records the technical reasons")

	assert.NoError(t, requireMCPServers(assistantJob(profiles.Assistant{}), "Acme AI", unavailable))
	assert.NoError(t, requireMCPServers(playbookJob(profiles.Playbook{Name: "coder"}), "Acme AI", nil))
}

// Each way a named server can be missing, from the registry's rows: a turn with nobody in the
// deployment behind it, a member, and a member's own connection in each state.
func TestWhyAServerIsUnavailable(t *testing.T) {
	shared := func(enabled, fallback bool) mcp.Server {
		s := registered("wiki", enabled, 1)
		s.Fallback = fallback
		return s
	}
	own := func(owner string, enabled bool, version int32, kind string) mcp.Server {
		s := registered("wiki", enabled, version)
		s.Owner, s.AuthKind = owner, kind
		return s
	}
	for _, tc := range []struct {
		name  string
		owner string
		rows  []mcp.Server
		want  mcpGap
	}{
		{"nobody behind the turn, only personal connections", "", []mcp.Server{own("ada@acme.com", true, 1, mcp.AuthToken)}, mcpNoAccount},
		{"nobody behind the turn, no rows", "", nil, mcpUnregistered},
		{"nobody behind the turn, shared off", "", []mcp.Server{shared(false, true)}, mcpSharedOff},
		{"a member with none", "bo@acme.com", nil, mcpNotConnected},
		{"a member with none, shared not offered", "bo@acme.com", []mcp.Server{shared(true, false)}, mcpNotConnected},
		{"a member with somebody else's only", "bo@acme.com", []mcp.Server{own("ada@acme.com", true, 1, mcp.AuthToken)}, mcpNotConnected},
		{"a member's own, turned off", "ada@acme.com", []mcp.Server{own("ada@acme.com", false, 1, mcp.AuthToken)}, mcpPersonOff},
		{"a member's own, sign-in unfinished", "ada@acme.com", []mcp.Server{own("ada@acme.com", true, 0, mcp.AuthOAuth)}, mcpSignIn},
		{"a member falls back to a shared one that is off", "bo@acme.com", []mcp.Server{shared(false, true)}, mcpSharedOff},
	} {
		got, unavailable, err := resolveMCPServers(tc.owner, []string{"wiki"}, tc.rows)
		require.NoError(t, err, tc.name)
		assert.Empty(t, got, tc.name)
		assert.Equal(t, []mcpUnavailable{{Name: "wiki", Gap: tc.want}}, unavailable, tc.name)
	}
}

// What the person reads, for each gap: the deployment's display name, the server's name,
// and the one thing to do.
func TestWhatThePersonIsToldAboutAMissingServer(t *testing.T) {
	for gap, want := range map[mcpGap]string{
		mcpNoAccount:    "You need an Acme AI account with wiki connected to do this. Sign in to Acme AI, connect wiki, then ask again.",
		mcpNotConnected: "You haven't connected wiki yet. Connect it in Acme AI, then ask again.",
		mcpSignIn:       "Your wiki connection in Acme AI isn't finished. Finish connecting it, then ask again.",
		mcpPersonOff:    "Your wiki connection in Acme AI is turned off. Turn it on, then ask again.",
		mcpSharedOff:    "wiki is turned off in Acme AI right now. Ask an admin to turn it back on.",
		mcpUnregistered: "wiki isn't set up in Acme AI yet. Ask an admin to add it.",
	} {
		assert.Equal(t, want, gap.message("Acme AI", "wiki"))
	}
	assert.Equal(t, "You need a Podium account with wiki connected to do this. Sign in to Podium, connect wiki, then ask again.",
		mcpNoAccount.message("Podium", "wiki"))
}

// A deployment with its own display name is never called Podium in what a person reads.
func TestMissingServerWordsUseTheDisplayName(t *testing.T) {
	app := displayNameFor("", branding{Deployment: "Acme AI"})
	for gap := mcpUnregistered; gap <= mcpLinearAppUnstored; gap++ {
		m := gap.message(app, "wiki")
		assert.NotContains(t, m, "Podium", m)
		assert.NotContains(t, m, "http", "no links: %s", m)
		assert.NotContains(t, gap.reason(app), "Podium", gap.reason(app))
	}
}

// The brief carries the unavailable servers, so the runtime can name them in the prompt.
func TestUnavailableServersReachTheBrief(t *testing.T) {
	p := BriefPlaybook{UnavailableMCPServers: []BriefUnavailableMCPServer{{Name: "gmail", Reason: mcpNotConnected.reason("Podium")}}}
	raw, err := json.Marshal(p)
	require.NoError(t, err)
	assert.Contains(t, string(raw), `"unavailable_mcp_servers":[{"name":"gmail","reason":`)

	p.UnavailableMCPServers = nil
	raw, err = json.Marshal(p)
	require.NoError(t, err)
	assert.NotContains(t, string(raw), "unavailable_mcp_servers")
}

// A server's JSON config reaches the brief as written.
func TestAServersConfigIsCarriedInTheBrief(t *testing.T) {
	playbook := profiles.Playbook{MCPServers: []string{"grafana"}}
	c := skillsConductor(t, "", playbook)
	playbook = c.profiles.Current().Playbooks["coder"]
	srv := registered("grafana", true, 1)
	srv.Config = `{"headers": {"X-Grafana-URL": "https://stack.grafana.net"}, "timeout": 30000, "whatever": "yes"}`

	choice := c.profiles.Current().Resolve(playbook, profiles.Override{})
	b := c.brief(t.Context(), store.Session{ID: "sess_1"}, playbookJob(playbook), "turn_1",
		InboundEvent{SourceKind: SourceChat, Ref: "chat_1", Text: "go"}, nil, nil, []mcp.Server{srv}, choice)

	require.Len(t, b.Playbook.MCPServers, 1)
	config := b.Playbook.MCPServers[0].Config
	assert.Equal(t, map[string]any{"X-Grafana-URL": "https://stack.grafana.net"}, config["headers"])
	assert.Equal(t, float64(30000), config["timeout"])
	assert.Equal(t, "yes", config["whatever"])

	srv.Config = "[]"
	_, _, err := resolveMCPServers("", []string{"grafana"}, []mcp.Server{srv})
	assert.Error(t, err)
}
