package auth

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/proto/podium/v1/podiumv1connect"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

type fakeListener struct {
	id  transport.Identity
	err error
}

func (f fakeListener) Listen(context.Context) (net.Listener, error) { return nil, nil }
func (f fakeListener) Identify(*http.Request) (transport.Identity, error) {
	return f.id, f.err
}

func TestWrapNilStoreIsInner(t *testing.T) {
	t.Parallel()
	inner := fakeListener{id: transport.Identity{Kind: transport.KindLocalToken, Login: "local"}}
	require.Equal(t, inner, Wrap(inner, nil))
}

func TestRestrictUnclaimedNoopWithoutStore(t *testing.T) {
	t.Parallel()
	called := false
	h := RestrictUnclaimed(nil, false, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		called = true
	}))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/podium.v1.TaskService/CreateTask", nil)
	h.ServeHTTP(rec, req)
	require.True(t, called)
}

// A tailnet-only deployment (Google off) asks its people to claim it too: roles mean nothing
// without an owner. The local token, nodes and the conductor are not people and go through.
func TestRestrictUnclaimedHoldsAPersonWithoutGoogle(t *testing.T) {
	t.Parallel()
	view := fakeView{instErr: store.ErrNotFound}
	h := RestrictUnclaimed(view, false, okHandler())
	rec := hit(h, podiumv1connect.TaskServiceCreateTaskProcedure, user("alice@acme.com"))
	require.Equal(t, http.StatusForbidden, rec.Code)
	require.Contains(t, rec.Body.String(), "claim it")
	for _, path := range []string{podiumv1connect.IdentityServiceWhoAmIProcedure, podiumv1connect.IdentityServiceClaimProcedure} {
		require.Equal(t, http.StatusOK, hit(h, path, user("alice@acme.com")).Code, path)
	}
	for _, kind := range []transport.IdentityKind{transport.KindLocalToken, transport.KindNode, transport.KindAgent} {
		rec := hit(h, podiumv1connect.TaskServiceCreateTaskProcedure, transport.Identity{Kind: kind, Login: "local"})
		require.Equal(t, http.StatusOK, rec.Code, kind)
	}
}

// The claimed domain limits who may sign in only with Google: a tailnet holds logins from
// several domains, and being on it is the boundary.
func TestRestrictUnclaimedMatchesDomainOnlyWithGoogle(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@github", store.RoleMember)
	path := podiumv1connect.TaskServiceCreateTaskProcedure
	require.Equal(t, http.StatusOK, hit(RestrictUnclaimed(view, false, okHandler()), path, user("bob@github")).Code)
	require.Equal(t, http.StatusForbidden, hit(RestrictUnclaimed(view, true, okHandler()), path, user("bob@github")).Code)
	require.Equal(t, http.StatusOK, hit(RestrictUnclaimed(view, true, okHandler()), path, user("carol@acme.com")).Code)
}

func TestUnclaimedPath(t *testing.T) {
	t.Parallel()
	require.True(t, unclaimedPath(podiumv1connect.IdentityServiceWhoAmIProcedure))
	require.True(t, unclaimedPath(podiumv1connect.IdentityServiceClaimProcedure))
	require.False(t, unclaimedPath("/podium.v1.TaskService/CreateTask"))
}

func TestSessionTokenPrefersCookie(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(&http.Cookie{Name: CookieName, Value: "sess-cookie"})
	req.Header.Set("Authorization", "Bearer sess-header")
	require.Equal(t, "sess-cookie", sessionToken(req))
}

func TestSessionTokenIgnoresBearer(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer sess-header")
	require.Empty(t, sessionToken(req), "v1 sessions are cookies; the bearer is the local token")
}

func TestGoogleEnabled(t *testing.T) {
	t.Parallel()
	require.False(t, Google{ClientID: "x"}.Enabled())
	require.False(t, Google{ClientSecret: "y"}.Enabled())
	require.True(t, Google{ClientID: "x", ClientSecret: "y"}.Enabled())
}
