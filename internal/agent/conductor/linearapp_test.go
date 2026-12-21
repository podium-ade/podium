package conductor

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/mcp"
	"github.com/podium-ade/podium/internal/agent/podium"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/proto/podium/v1/podiumv1connect"
	"github.com/podium-ade/podium/pkg/spec"
)

// appToken is what the Linear app's token source answers in these tests.
const appToken = "lin_oauth_app_8f2c41d9"

// setVault records the secrets the conductor writes.
type setVault struct {
	podiumv1connect.UnimplementedSecretServiceHandler
	mu   sync.Mutex
	sets map[string][]string
}

func (v *setVault) SetSecret(
	_ context.Context, req *connect.Request[podiumv1.SetSecretRequest],
) (*connect.Response[podiumv1.SetSecretResponse], error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.sets[req.Msg.GetName()] = append(v.sets[req.Msg.GetName()], string(req.Msg.GetValue()))
	return connect.NewResponse(&podiumv1.SetSecretResponse{}), nil
}

func (v *setVault) writes(name string) []string {
	v.mu.Lock()
	defer v.mu.Unlock()
	return append([]string(nil), v.sets[name]...)
}

// linearAppConductor is a conductor whose Linear app answers token, or err when token is "",
// with a vault that records what it is given and a log the test can read.
func linearAppConductor(t *testing.T, token string) (*Conductor, *setVault, *bytes.Buffer) {
	t.Helper()
	vault := &setVault{sets: map[string][]string{}}
	mux := http.NewServeMux()
	mux.Handle(podiumv1connect.NewSecretServiceHandler(vault))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	logs := &bytes.Buffer{}
	c := &Conductor{
		podium: podium.New(srv.URL, "agent-token"),
		logger: slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		linearAppToken: func(context.Context) (string, error) {
			if token == "" {
				return "", errors.New("linear: the app was revoked")
			}
			return token, nil
		},
		host: &HostRuntime{Credential: func(context.Context, string) (string, error) { return "sk-model", nil }},
	}
	return c, vault, logs
}

// The three ways a turn gets Linear, as these tests name them.
var (
	asApp      = linearAccess{mode: store.IdentityApp}
	personOnly = linearAccess{mode: store.IdentityPersonOnly}
	fromLinear = linearAccess{mode: store.IdentityPersonThenApp, fromLinear: true}
)

// rowsWithAdasLinear is a registry with Ada's own Linear and a company wiki.
var rowsWithAdasLinear = []mcp.Server{
	{Owner: "ada@acme.com", Name: "linear", URL: mcp.LinearURL, Enabled: true, AuthKind: mcp.AuthOAuth, TokenSecretVersion: 2},
	{Name: "wiki", URL: "https://wiki.example/mcp", Enabled: true, Fallback: true, TokenSecretVersion: 1},
}

// A run as Podium gets Linear signed in as the app, in the place its job named it; the
// registry's Linear is nobody's to spend on it.
func TestARunAsPodiumGetsLinearAsTheApp(t *testing.T) {
	c, vault, logs := linearAppConductor(t, appToken)
	j := assistantJob(profiles.Assistant{MCPServers: []string{"wiki", "linear"}})

	servers, unavailable, err := c.turnMCPServers(t.Context(), j, "", asApp, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 2)
	assert.Equal(t, "wiki", servers[0].Name)
	assert.Equal(t, mcp.LinearAppServer(), servers[1])
	assert.Empty(t, vault.writes(mcp.LinearAppTokenSecret), "a host turn reads the token itself")

	// A host turn: the token in the runtime's environment, under the variable the brief names.
	h := &hostRun{r: &turnRun{sink: &sink{c: c}}, provider: &BriefProvider{ID: "anthropic", APIKeyEnv: "ANTHROPIC_API_KEY"},
		servers: servers[1:]}
	env, err := h.env(t.Context(), hostPaths{})
	require.NoError(t, err)
	assert.Contains(t, env, mcp.TokenEnv("linear")+"="+appToken)

	// The brief names the server and the variable, not the token.
	playbook := profiles.Playbook{MCPServers: []string{"linear"}}
	sc := skillsConductor(t, "", playbook)
	choice := sc.profiles.Current().Resolve(sc.profiles.Current().Playbooks["coder"], profiles.Override{})
	b := sc.brief(t.Context(), store.Session{ID: "sess_1"}, j, "turn_1",
		InboundEvent{SourceKind: SourceChat, Ref: "chat_1", Text: "go"}, nil, nil, servers, choice)
	encoded, err := b.Encode()
	require.NoError(t, err)
	raw, err := base64.StdEncoding.DecodeString(encoded)
	require.NoError(t, err)
	encoded = string(raw)
	assert.Contains(t, encoded, mcp.LinearURL)
	assert.Contains(t, encoded, mcp.TokenEnv("linear"))
	assert.NotContains(t, encoded, appToken)
	assert.NotContains(t, logs.String(), appToken)
}

// A task container receives the app's token as every MCP credential: a secret the task spec
// names, which the conductor writes once for each token rather than once a run.
func TestATaskRunAsPodiumReceivesTheAppsTokenAsASecret(t *testing.T) {
	c, vault, logs := linearAppConductor(t, appToken)
	j := playbookJob(profiles.Playbook{Name: "investigate", MCPServers: []string{"linear"}})

	servers, unavailable, err := c.turnMCPServers(t.Context(), j, "", asApp, nil)
	require.NoError(t, err)
	assert.Empty(t, unavailable, "a playbook naming linear has it, though the registry has none")
	require.Equal(t, []mcp.Server{mcp.LinearAppServer()}, servers)
	_, _, err = c.turnMCPServers(t.Context(), j, "", asApp, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{appToken}, vault.writes(mcp.LinearAppTokenSecret), "the same token is written once")

	sc := skillsConductor(t, "", profiles.Playbook{MCPServers: []string{"linear"}})
	playbook := sc.profiles.Current().Playbooks["coder"]
	choice := sc.profiles.Current().Resolve(playbook, profiles.Override{})
	sp := sc.taskSpec(chatSource{}, playbook, "encoded-brief", InboundEvent{}, nil, servers, choice, "", "")
	assert.Contains(t, sp.Secrets, spec.SecretRef{
		Name: mcp.LinearAppTokenSecret, Target: spec.SecretTargetEnv, Key: mcp.TokenEnv("linear"),
	})
	assert.NotContains(t, logs.String(), appToken)

	// The secret is the conductor's: it is under the prefix a playbook may not name
	// (profiles.refuseReservedSecrets), so no playbook gets the token without naming linear.
	assert.True(t, strings.HasPrefix(mcp.LinearAppTokenSecret, mcp.SecretPrefix))
}

// A run a person is behind keeps their own Linear, exactly as before.
func TestAPersonsRunKeepsTheirOwnLinear(t *testing.T) {
	c, vault, _ := linearAppConductor(t, appToken)
	j := assistantJob(profiles.Assistant{MCPServers: []string{"linear"}})

	servers, unavailable, err := c.turnMCPServers(t.Context(), j, "ada@acme.com", personOnly, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 1)
	assert.Equal(t, "ada@acme.com", servers[0].Owner)
	assert.Equal(t, mcp.AuthOAuth, servers[0].AuthKind)
	assert.Equal(t, mcp.PersonalTokenSecret("linear"), mcp.CredentialSecret(servers[0]))
	assert.Empty(t, vault.writes(mcp.LinearAppTokenSecret))
}

// With no Linear app, or one Linear revoked, a run as Podium runs without Linear and is told
// why, a playbook included; it never falls back to a person's or the company's Linear.
func TestARunAsPodiumWithNoLinearAppRunsWithoutLinear(t *testing.T) {
	for name, c := range map[string]*Conductor{
		"revoked": func() *Conductor { c, _, _ := linearAppConductor(t, ""); return c }(),
		"none": func() *Conductor {
			c, _, _ := linearAppConductor(t, appToken)
			c.linearAppToken = nil
			return c
		}(),
	} {
		for _, j := range []job{
			assistantJob(profiles.Assistant{MCPServers: []string{"linear", "wiki"}}),
			playbookJob(profiles.Playbook{Name: "investigate", MCPServers: []string{"linear", "wiki"}}),
		} {
			rows := append([]mcp.Server{{Name: "linear", URL: mcp.LinearURL, Enabled: true, TokenSecretVersion: 1}},
				rowsWithAdasLinear...)
			servers, unavailable, err := c.turnMCPServers(t.Context(), j, "", asApp, rows)
			require.NoError(t, err, name)
			require.Len(t, servers, 1, name)
			assert.Equal(t, "wiki", servers[0].Name, name)
			assert.Equal(t, []BriefUnavailableMCPServer{{Name: "linear", Reason: mcpNoLinearApp.reason(displayNameFor("", c.branding(t.Context())))}}, unavailable, name)
		}
	}
}

func TestARunAsPodiumThatNamesNoLinearGetsNone(t *testing.T) {
	c, vault, _ := linearAppConductor(t, appToken)
	j := playbookJob(profiles.Playbook{Name: "digest", MCPServers: []string{"wiki"}})
	servers, unavailable, err := c.turnMCPServers(t.Context(), j, "", asApp, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 1)
	assert.Equal(t, "wiki", servers[0].Name)
	assert.Empty(t, vault.writes(mcp.LinearAppTokenSecret))
}

func TestARunIsPodiumsOnlyWithNobodyBehindIt(t *testing.T) {
	c := &Conductor{}
	ref := &RoutineRef{RoutineID: "rtn_1", RunID: "run_1"}
	assert.False(t, c.runsAsPodium(t.Context(), "ada@acme.com", ref), "a personal routine's run is its owner's")
	assert.False(t, c.runsAsPodium(t.Context(), "", nil), "a turn that is no routine's run")
	assert.False(t, c.runsAsPodium(t.Context(), "", ref), "with no database there is no system routine to be")
}

// Somebody who is not in Podium, or has not connected Linear, assigns an issue to Podium: the
// turn is from Linear, so the playbook it delegates to has Linear as the app rather than
// failing for want of the person's own.
func TestATurnFromLinearWithNobodysLinearUsesTheApp(t *testing.T) {
	c, _, _ := linearAppConductor(t, appToken)
	j := playbookJob(profiles.Playbook{Name: "investigate", MCPServers: []string{"wiki", "linear"}})
	for _, login := range []string{"", "bo@acme.com"} {
		servers, unavailable, err := c.turnMCPServers(t.Context(), j, login, fromLinear, rowsWithAdasLinear)
		require.NoError(t, err, login)
		assert.Empty(t, unavailable, login)
		require.Len(t, servers, 2, login)
		assert.Equal(t, "wiki", servers[0].Name)
		assert.Equal(t, mcp.LinearAppServer(), servers[1], login)
	}
}

// A person who connected their own Linear acts as themselves in a turn from Linear.
func TestATurnFromLinearKeepsThePersonsOwnLinear(t *testing.T) {
	c, vault, _ := linearAppConductor(t, appToken)
	j := playbookJob(profiles.Playbook{Name: "investigate", MCPServers: []string{"linear"}})
	servers, unavailable, err := c.turnMCPServers(t.Context(), j, "ada@acme.com", fromLinear, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 1)
	assert.Equal(t, "ada@acme.com", servers[0].Owner)
	assert.Empty(t, vault.writes(mcp.LinearAppTokenSecret))
}

// The assistant in a turn from Linear has Linear though it names none; a playbook keeps to
// what it declares.
func TestTheAssistantFromLinearHasLinearUnnamed(t *testing.T) {
	c, _, _ := linearAppConductor(t, appToken)
	servers, unavailable, err := c.turnMCPServers(t.Context(),
		assistantJob(profiles.Assistant{MCPServers: []string{"wiki"}}), "", fromLinear, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 2)
	assert.Equal(t, "wiki", servers[0].Name)
	assert.Equal(t, mcp.LinearAppServer(), servers[1])

	servers, unavailable, err = c.turnMCPServers(t.Context(),
		assistantJob(profiles.Assistant{}), "ada@acme.com", fromLinear, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 1)
	assert.Equal(t, "ada@acme.com", servers[0].Owner, "the person's own, when they have it")

	servers, unavailable, err = c.turnMCPServers(t.Context(),
		playbookJob(profiles.Playbook{Name: "digest", MCPServers: []string{"wiki"}}), "", fromLinear, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	require.Len(t, servers, 1)
	assert.Equal(t, "wiki", servers[0].Name)
}

// A person who turned their own Linear off is not overruled by the app.
func TestATurnFromLinearRespectsLinearTurnedOff(t *testing.T) {
	c, _, _ := linearAppConductor(t, appToken)
	rows := []mcp.Server{{Owner: "ada@acme.com", Name: "linear", URL: mcp.LinearURL, Enabled: false,
		AuthKind: mcp.AuthOAuth, TokenSecretVersion: 2}}
	servers, unavailable, err := c.turnMCPServers(t.Context(),
		assistantJob(profiles.Assistant{MCPServers: []string{"linear"}}), "ada@acme.com", fromLinear, rows)
	require.NoError(t, err)
	assert.Empty(t, servers)
	assert.Equal(t, []BriefUnavailableMCPServer{{Name: "linear", Reason: mcpPersonOff.reason("Podium")}}, unavailable)
}

func TestLinearAccessOf(t *testing.T) {
	c := &Conductor{}
	assert.Equal(t, fromLinear, c.linearAccessOf(t.Context(), "", nil, SourceLinear, profiles.Playbook{}),
		"the default policy, from Linear")
	assert.Equal(t, linearAccess{mode: store.IdentityPersonThenApp},
		c.linearAccessOf(t.Context(), "ada@acme.com", nil, SourceChat, profiles.Playbook{}))
	assert.Equal(t, linearAccess{mode: store.IdentityPersonOnly},
		c.linearAccessOf(t.Context(), "ada@acme.com", nil, SourceChat, profiles.Playbook{PersonalAccounts: true}),
		"a playbook that requires personal accounts is theirs only, whatever the policy")
}

// "Theirs only" never stands the app in, from Linear or anywhere else.
func TestLinearTheirsOnlyNeverUsesTheApp(t *testing.T) {
	c, vault, _ := linearAppConductor(t, appToken)
	j := playbookJob(profiles.Playbook{Name: "investigate", MCPServers: []string{"linear"}})
	_, _, err := c.turnMCPServers(t.Context(), j, "bo@acme.com",
		linearAccess{mode: store.IdentityPersonOnly, fromLinear: true}, rowsWithAdasLinear)
	require.ErrorContains(t, err, mcpNotConnected.message("Podium", "linear"), "a playbook fails without it, as before")

	servers, unavailable, err := c.turnMCPServers(t.Context(),
		assistantJob(profiles.Assistant{MCPServers: []string{"linear"}}), "bo@acme.com", personOnly, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, servers)
	assert.Equal(t, []BriefUnavailableMCPServer{{Name: "linear", Reason: mcpNotConnected.reason("Podium")}}, unavailable)
	assert.Empty(t, vault.writes(mcp.LinearAppTokenSecret))
}

// "Theirs, else the organization's" is not only for turns from Linear: a web chat of somebody
// with no Linear of their own gets the app's.
func TestLinearTheirsElseTheAppHoldsInAWebChat(t *testing.T) {
	c, _, _ := linearAppConductor(t, appToken)
	servers, unavailable, err := c.turnMCPServers(t.Context(),
		assistantJob(profiles.Assistant{MCPServers: []string{"linear"}}), "bo@acme.com",
		linearAccess{mode: store.IdentityPersonThenApp}, rowsWithAdasLinear)
	require.NoError(t, err)
	assert.Empty(t, unavailable)
	assert.Equal(t, []mcp.Server{mcp.LinearAppServer()}, servers)
}
