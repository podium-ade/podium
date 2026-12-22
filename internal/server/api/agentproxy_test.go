package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/access"
	"github.com/podium-ade/podium/internal/transport"
)

const (
	agentProcedure = "/podium.agent.v1.AgentService/GetSettings"
	agentToken     = "agenttoken"
)

// echoHeaders is a stand-in conductor that reports what actually arrived.
func echoHeaders(t *testing.T) (*httptest.Server, *[]*http.Request) {
	t.Helper()
	var seen []*http.Request
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Clone(r.Context()))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"authorization":` + quote(r.Header.Get("Authorization")) +
			`,"login":` + quote(r.Header.Get(AgentLoginHeader)) +
			`,"scope":` + quote(r.Header.Get(AgentScopeHeader)) +
			`,"infra":` + quote(r.Header.Get(AgentInfraHeader)) +
			`,"permissions":` + quote(r.Header.Get(AgentPermissionsHeader)) +
			`,"path":` + quote(r.URL.Path) + `}`))
	}))
	t.Cleanup(srv.Close)
	return srv, &seen
}

func quote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// call sends one request through the proxy with id as the authenticated identity, the way
// transport.WithIdentity would have.
func call(t *testing.T, h http.Handler, id *transport.Identity, mutate func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, agentProcedure, strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	if mutate != nil {
		mutate(req)
	}
	if id != nil {
		req = req.WithContext(transport.NewContext(req.Context(), *id))
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestAgentProxyReplacesTheCredentialAndAssertsTheLogin(t *testing.T) {
	upstream, seen := echoHeaders(t)
	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil)
	require.NoError(t, err)

	rec := call(t, proxy, &transport.Identity{Kind: transport.KindUser, Login: "alice@example.com"},
		func(r *http.Request) {
			// What a browser actually sends: the dev token. The conductor must never see it.
			r.Header.Set("Authorization", "Bearer devtoken")
		})
	require.Equal(t, http.StatusOK, rec.Code)

	var got map[string]string
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, "Bearer "+agentToken, got["authorization"])
	assert.Equal(t, "alice@example.com", got["login"])
	assert.Empty(t, got["scope"], "a signed-in user does not see every chat")
	assert.Equal(t, agentProcedure, got["path"], "the Connect procedure path is forwarded verbatim")
	require.Len(t, *seen, 1)
}

// The spoofing case. A client that writes its own X-Podium-Login must not be able to tell
// the conductor it is somebody else: the header is the server's word, and the server's only.
func TestAgentProxyDropsAClientSuppliedLogin(t *testing.T) {
	upstream, _ := echoHeaders(t)
	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil)
	require.NoError(t, err)

	rec := call(t, proxy, &transport.Identity{Kind: transport.KindUser, Login: "alice@example.com"},
		func(r *http.Request) {
			r.Header.Set(AgentLoginHeader, "root")
			r.Header.Add(AgentLoginHeader, "admin")
			r.Header.Set(AgentScopeHeader, agentScopeAll)
		})
	require.Equal(t, http.StatusOK, rec.Code)

	var got map[string]string
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, "alice@example.com", got["login"])
	assert.NotContains(t, got["login"], "root")
	assert.NotContains(t, got["login"], "admin")
	assert.Empty(t, got["scope"], "a client cannot grant itself the dev token's view")
}

func TestAgentProxyLoginPerIdentityKind(t *testing.T) {
	upstream, _ := echoHeaders(t)
	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil)
	require.NoError(t, err)

	tests := []struct {
		name  string
		id    *transport.Identity
		want  string
		scope string
	}{
		{"a tailnet user", &transport.Identity{Kind: transport.KindUser, Login: "bob@example.com"}, "bob@example.com", ""},
		{"the local token", &transport.Identity{Kind: transport.KindLocalToken, Login: "local"}, "local", agentScopeAll},
		{"the conductor", &transport.Identity{Kind: transport.KindAgent, Login: "agent"}, "agent", ""},
		// Only reachable by calling the proxy without the middleware, which is a wiring bug
		// rather than a request; it must still not produce an empty header.
		{"no identity at all", nil, "unknown", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rec := call(t, proxy, tc.id, nil)
			require.Equal(t, http.StatusOK, rec.Code)
			var got map[string]string
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
			assert.Equal(t, tc.want, got["login"])
			assert.Equal(t, tc.scope, got["scope"])
		})
	}
}

func TestAgentProxyMarksAnAdminAndDropsAClientInfraHeader(t *testing.T) {
	upstream, _ := echoHeaders(t)
	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil, func(ctx context.Context) AgentCaller {
		id, ok := transport.From(ctx)
		if ok && id.Login == "admin@acme.com" {
			return AgentCaller{Infra: true, Permissions: access.Full()}
		}
		return AgentCaller{}
	})
	require.NoError(t, err)

	admin := call(t, proxy, &transport.Identity{Kind: transport.KindUser, Login: "admin@acme.com"}, nil)
	require.Equal(t, http.StatusOK, admin.Code)
	var got map[string]string
	require.NoError(t, json.Unmarshal(admin.Body.Bytes(), &got))
	assert.Equal(t, "1", got["infra"])

	member := call(t, proxy, &transport.Identity{Kind: transport.KindUser, Login: "bob@acme.com"},
		func(r *http.Request) { r.Header.Set(AgentInfraHeader, "1") })
	require.Equal(t, http.StatusOK, member.Code)
	require.NoError(t, json.Unmarshal(member.Body.Bytes(), &got))
	assert.Empty(t, got["infra"], "a member cannot grant itself the bot MCP list")

	local := call(t, proxy, &transport.Identity{Kind: transport.KindLocalToken, Login: "local"}, nil)
	require.Equal(t, http.StatusOK, local.Code)
	require.NoError(t, json.Unmarshal(local.Body.Bytes(), &got))
	assert.Equal(t, "1", got["infra"], "the dev token may edit the bot list")
}

func TestAgentProxySendsWhatARoleAllowsAndDropsAClientCopy(t *testing.T) {
	upstream, _ := echoHeaders(t)
	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil, func(context.Context) AgentCaller {
		return AgentCaller{Permissions: access.Permissions{access.MCP: access.Edit, access.Chat: access.View}}
	})
	require.NoError(t, err)

	rec := call(t, proxy, &transport.Identity{Kind: transport.KindUser, Login: "ops@acme.com"},
		func(r *http.Request) { r.Header.Set(AgentPermissionsHeader, "secrets:edit") })
	require.Equal(t, http.StatusOK, rec.Code)
	var got map[string]string
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, "chat:view,mcp:edit", got["permissions"], "the server's word, never the browser's")
	assert.Empty(t, got["infra"], "a custom role is not a built-in admin")
}

func TestAgentProxyRefusesANode(t *testing.T) {
	upstream, seen := echoHeaders(t)
	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil)
	require.NoError(t, err)

	rec := call(t, proxy, &transport.Identity{Kind: transport.KindNode, Login: "worker-1"}, nil)
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Empty(t, *seen, "the request must not reach the conductor at all")
}

// A conductor that is down has to look like a Connect error to a Connect client, or the
// page renders a JSON parse failure instead of "the conductor is down".
func TestAgentProxyAnswersAConnectErrorWhenTheConductorIsDown(t *testing.T) {
	upstream, _ := echoHeaders(t)
	url := upstream.URL
	upstream.Close()

	proxy, err := NewAgentProxy(url, agentToken, nil)
	require.NoError(t, err)
	rec := call(t, proxy, &transport.Identity{Kind: transport.KindLocalToken, Login: "local"}, nil)

	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
	var body struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "unavailable", body.Code)
	assert.Equal(t, "podium-agent is not reachable", body.Message)
}

func TestAgentProxyStreamsWithoutBuffering(t *testing.T) {
	// FlushInterval -1 is what step 21's server-streaming StreamChat needs. The observable
	// part here is that the response is not answered with a Content-Length, i.e. it was
	// streamed rather than collected.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/connect+json")
		w.WriteHeader(http.StatusOK)
		for range 3 {
			_, _ = w.Write([]byte("frame\n"))
			w.(http.Flusher).Flush()
		}
	}))
	defer upstream.Close()

	proxy, err := NewAgentProxy(upstream.URL, agentToken, nil)
	require.NoError(t, err)
	srv := httptest.NewServer(proxy)
	defer srv.Close()

	res, err := srv.Client().Post(srv.URL+agentProcedure, "application/connect+json", strings.NewReader("{}"))
	require.NoError(t, err)
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	assert.Equal(t, "frame\nframe\nframe\n", string(body))
	assert.Equal(t, int64(-1), res.ContentLength, "a streamed response has no length")
}

func TestNewAgentProxyRefusesAnUnparseableURL(t *testing.T) {
	_, err := NewAgentProxy("http://[::1", agentToken, nil)
	require.Error(t, err)
}
