package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/podium-ade/podium/internal/access"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
	"github.com/podium-ade/podium/internal/proto/podium/agent/v1/agentv1connect"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/proto/podium/v1/podiumv1connect"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

type fakeView struct {
	inst    store.Instance
	instErr error
	users   map[string]store.User
	// member stands in for the organization's Member role; nil is access.DefaultMember.
	member access.Permissions
	// custom is what each login's custom roles give together.
	custom map[string]access.Permissions
	// accessErr fails UserAccess, as a database blip would.
	accessErr error
}

// UserAccess is store.UserAccess over the fake's rows.
func (f fakeView) UserAccess(_ context.Context, login string) (store.Access, error) {
	if f.accessErr != nil {
		return store.Access{}, f.accessErr
	}
	builtin := store.CanonicalRole(f.users[login].Roles)
	if builtin == store.RoleOwner || builtin == store.RoleAdmin {
		return store.Access{Builtin: builtin, Permissions: access.Full()}, nil
	}
	perms := access.DefaultMember()
	if f.member != nil {
		perms = f.member.Clone()
	}
	perms.Add(f.custom[login])
	return store.Access{Builtin: builtin, Permissions: perms}, nil
}

func (f fakeView) GetInstance(context.Context) (store.Instance, error) {
	if f.instErr != nil {
		return store.Instance{}, f.instErr
	}
	return f.inst, nil
}

func (f fakeView) GetUser(_ context.Context, login string) (store.User, error) {
	u, ok := f.users[login]
	if !ok {
		return store.User{}, store.ErrNotFound
	}
	return u, nil
}

func TestRestrictRBACNoopWithoutStore(t *testing.T) {
	t.Parallel()
	called := false
	h := RestrictRBAC(nil, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		called = true
	}))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, podiumv1connect.NodeAdminServiceDrainNodeProcedure, nil)
	h.ServeHTTP(rec, req)
	require.True(t, called)
}

// A Tailscale login is a person like a Google session: once the instance is claimed its roles
// apply, with no Google sign-in configured anywhere.
func TestRestrictRBACAppliesToATailnetLogin(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@github", store.RoleMember)
	rec := hit(RestrictRBAC(view, okHandler()), podiumv1connect.NodeAdminServiceDrainNodeProcedure, user("bob@github"))
	require.Equal(t, http.StatusForbidden, rec.Code)
}

func TestRestrictRBACSkipsMachines(t *testing.T) {
	t.Parallel()
	view := claimedView("alice@acme.com", store.RoleMember)
	for _, kind := range []transport.IdentityKind{transport.KindLocalToken, transport.KindNode, transport.KindAgent} {
		t.Run(string(kind), func(t *testing.T) {
			t.Parallel()
			called := false
			h := RestrictRBAC(view, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				called = true
			}))
			rec := hit(h, podiumv1connect.NodeAdminServiceDrainNodeProcedure, transport.Identity{
				Kind:  kind,
				Login: "local",
			})
			require.Equal(t, http.StatusOK, rec.Code)
			require.True(t, called)
		})
	}
}

func TestRestrictRBACMemberCannotDrain(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@acme.com", store.RoleMember)
	h := RestrictRBAC(view, okHandler())
	rec := hit(h, podiumv1connect.NodeAdminServiceDrainNodeProcedure, user("bob@acme.com"))
	require.Equal(t, http.StatusForbidden, rec.Code)
	require.Contains(t, rec.Body.String(), "edit access to compute")
}

func TestRestrictRBACAdminCanDrainButNotSetRoles(t *testing.T) {
	t.Parallel()
	view := claimedView("cara@acme.com", store.RoleAdmin)
	h := RestrictRBAC(view, okHandler())

	drain := hit(h, podiumv1connect.NodeAdminServiceDrainNodeProcedure, user("cara@acme.com"))
	require.Equal(t, http.StatusOK, drain.Code)

	roles := hit(h, podiumv1connect.UserServiceSetUserRoleProcedure, user("cara@acme.com"))
	require.Equal(t, http.StatusForbidden, roles.Code)
	require.Contains(t, roles.Body.String(), "owner")
}

func TestRestrictRBACOwnerCanSetRoles(t *testing.T) {
	t.Parallel()
	view := claimedView("alice@acme.com", store.RoleOwner)
	h := RestrictRBAC(view, okHandler())
	rec := hit(h, podiumv1connect.UserServiceSetUserRoleProcedure, user("alice@acme.com"))
	require.Equal(t, http.StatusOK, rec.Code)
}

func TestRestrictRBACMemberCannotReadConnections(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@acme.com", store.RoleMember)
	h := RestrictRBAC(view, okHandler())
	rec := hit(h, agentv1connect.AgentServiceGetConnectionsProcedure, user("bob@acme.com"))
	require.Equal(t, http.StatusForbidden, rec.Code)
	require.Contains(t, rec.Body.String(), "edit access to connections")

	admin := claimedView("cara@acme.com", store.RoleAdmin)
	h = RestrictRBAC(admin, okHandler())
	require.Equal(t, http.StatusOK, hit(h, agentv1connect.AgentServiceGetConnectionsProcedure, user("cara@acme.com")).Code)
	owner := claimedView("alice@acme.com", store.RoleOwner)
	h = RestrictRBAC(owner, okHandler())
	require.Equal(t, http.StatusOK, hit(h, agentv1connect.AgentServiceSetGitHubConnectionProcedure, user("alice@acme.com")).Code)
}

func TestRestrictRBACMemberCanListAndCreateTasks(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@acme.com", store.RoleMember)
	h := RestrictRBAC(view, okHandler())
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.TaskServiceCreateTaskProcedure, user("bob@acme.com")).Code)
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.TaskServiceListTasksProcedure, user("bob@acme.com")).Code)
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.UserServiceListUsersProcedure, user("bob@acme.com")).Code)
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.SecretServiceListSecretsProcedure, user("bob@acme.com")).Code)
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.SecretServiceSetSecretProcedure, user("bob@acme.com")).Code,
		"a member may call SetSecret; the handler refuses a global write")
	require.Equal(t, http.StatusOK, hit(h, agentv1connect.AgentServiceCreateMcpServerProcedure, user("bob@acme.com")).Code,
		"a member may register their own MCP server; the conductor refuses a bot-list write")
}

func TestRestrictRBACCustomRoleAddsToMember(t *testing.T) {
	t.Parallel()
	view := claimedView("ops@acme.com", store.RoleMember)
	view.custom = map[string]access.Permissions{"ops@acme.com": {access.Compute: access.Edit, access.Chat: access.View}}
	view.member = access.Permissions{}
	h := RestrictRBAC(view, okHandler())
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.NodeAdminServiceDrainNodeProcedure, user("ops@acme.com")).Code)
	require.Equal(t, http.StatusOK, hit(h, agentv1connect.AgentServiceStreamChatProcedure, user("ops@acme.com")).Code)
	require.Equal(t, http.StatusForbidden, hit(h, agentv1connect.AgentServiceSendChatMessageProcedure, user("ops@acme.com")).Code,
		"view is not edit")
	require.Equal(t, http.StatusForbidden, hit(h, agentv1connect.AgentServiceListMemberRoutinesProcedure, user("ops@acme.com")).Code,
		"what only a built-in admin may do stays theirs, whatever a custom role grants")
	require.Equal(t, http.StatusForbidden, hit(h, podiumv1connect.UserServiceCreateRoleProcedure, user("ops@acme.com")).Code,
		"changing roles is the owner's")
}

func TestRestrictRBACMemberRoleCanBeNarrowed(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@acme.com", store.RoleMember)
	view.member = access.Permissions{access.Chat: access.Edit}
	h := RestrictRBAC(view, okHandler())
	require.Equal(t, http.StatusOK, hit(h, agentv1connect.AgentServiceSendChatMessageProcedure, user("bob@acme.com")).Code)
	rec := hit(h, podiumv1connect.TaskServiceListTasksProcedure, user("bob@acme.com"))
	require.Equal(t, http.StatusForbidden, rec.Code)
	require.Contains(t, rec.Body.String(), "view access to tasks")
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.SecretServiceSetSecretProcedure, user("bob@acme.com")).Code,
		"a person's own secret is never a permission to take away")
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.IdentityServiceWhoAmIProcedure, user("bob@acme.com")).Code)
}

func TestRestrictRBACDoesNotGuessWhenAccessCannotBeRead(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@acme.com", store.RoleMember)
	view.accessErr = errors.New("connection reset")
	h := RestrictRBAC(view, okHandler())
	require.Equal(t, http.StatusServiceUnavailable, hit(h, podiumv1connect.TaskServiceListTasksProcedure, user("bob@acme.com")).Code)
	require.Equal(t, http.StatusOK, hit(h, podiumv1connect.IdentityServiceWhoAmIProcedure, user("bob@acme.com")).Code,
		"WhoAmI asks nothing of the caller")
}

func TestRestrictRBACUnclaimedPassesThrough(t *testing.T) {
	t.Parallel()
	view := fakeView{instErr: store.ErrNotFound}
	h := RestrictRBAC(view, okHandler())
	rec := hit(h, podiumv1connect.TaskServiceCreateTaskProcedure, user("alice@acme.com"))
	require.Equal(t, http.StatusOK, rec.Code, "RestrictUnclaimed owns the unclaimed gate")
}

func TestRestrictRBACUnknownPathRequiresAdmin(t *testing.T) {
	t.Parallel()
	view := claimedView("bob@acme.com", store.RoleMember)
	h := RestrictRBAC(view, okHandler())
	rec := hit(h, "/podium.v1.FutureService/Boom", user("bob@acme.com"))
	require.Equal(t, http.StatusForbidden, rec.Code)

	admin := claimedView("cara@acme.com", store.RoleAdmin)
	h = RestrictRBAC(admin, okHandler())
	require.Equal(t, http.StatusOK, hit(h, "/podium.v1.FutureService/Boom", user("cara@acme.com")).Code)
}

func TestCatalogCoversEveryServerProcedure(t *testing.T) {
	t.Parallel()
	skip := map[string]bool{
		// Served on the conductor, not on podium-server's identity mux.
		"podium.agent.v1.TurnService":          true,
		"podium.agent.v1.GitCredentialService": true,
	}
	files := []protoreflect.FileDescriptor{
		podiumv1.File_podium_v1_identity_proto,
		podiumv1.File_podium_v1_user_proto,
		podiumv1.File_podium_v1_task_proto,
		podiumv1.File_podium_v1_admin_proto,
		podiumv1.File_podium_v1_node_proto,
		podiumv1.File_podium_v1_secret_proto,
		podiumv1.File_podium_v1_audit_proto,
		podiumv1.File_podium_v1_registry_proto,
		podiumv1.File_podium_v1_sandbox_proto,
		podiumv1.File_podium_v1_artifact_proto,
		podiumv1.File_podium_v1_snapshot_proto,
		podiumv1.File_podium_v1_organization_proto,
		agentv1.File_podium_agent_v1_agent_proto,
	}
	var missing []string
	seen := map[string]bool{}
	for _, fd := range files {
		svcs := fd.Services()
		for i := 0; i < svcs.Len(); i++ {
			svc := svcs.Get(i)
			if skip[string(svc.FullName())] {
				continue
			}
			methods := svc.Methods()
			for j := 0; j < methods.Len(); j++ {
				path := "/" + string(svc.FullName()) + "/" + string(methods.Get(j).Name())
				seen[path] = true
				if _, ok := catalog[path]; !ok {
					missing = append(missing, path)
				}
			}
		}
	}
	require.Empty(t, missing, "catalog is missing procedures; classify them in rbac.go")
	for path := range catalog {
		require.True(t, seen[path], "catalog has %s which is not a generated procedure", path)
	}
}

func claimedView(login, role string) fakeView {
	return fakeView{
		inst: store.Instance{HostedDomain: "acme.com", ClaimedBy: "alice@acme.com"},
		users: map[string]store.User{
			login: {Login: login, Roles: []string{role}},
		},
	}
}

func user(login string) transport.Identity {
	return transport.Identity{Kind: transport.KindUser, Login: login}
}

func okHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
}

func hit(h http.Handler, path string, id transport.Identity) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, path, nil)
	req = req.WithContext(transport.NewContext(req.Context(), id))
	h.ServeHTTP(rec, req)
	return rec
}
