package api

import (
	"context"
	"errors"
	"log/slog"
	"math"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/podium-ade/podium/internal/access"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

// UserService implements podium.v1.UserService.
type UserService struct {
	store  *store.Store
	logger *slog.Logger
	gate   *PlaybookGate
}

// SetPlaybookGate says whether roles are enforced here: where they are not, GetPlaybookScope
// answers every playbook, as RestrictRBAC gates nobody.
func (s *UserService) SetPlaybookGate(g *PlaybookGate) { s.gate = g }

// NewUserService returns the users API.
func NewUserService(st *store.Store, logger *slog.Logger) *UserService {
	if logger == nil {
		logger = slog.Default()
	}
	return &UserService{store: st, logger: logger}
}

// ListUsers returns every recorded login, most recently seen first.
func (s *UserService) ListUsers(
	ctx context.Context,
	_ *connect.Request[podiumv1.ListUsersRequest],
) (*connect.Response[podiumv1.ListUsersResponse], error) {
	rows, err := s.store.ListUsers(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	grants, err := s.store.UserRoleGrants(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	out := make([]*podiumv1.User, 0, len(rows))
	for _, u := range rows {
		pu := userToProto(u)
		pu.CustomRoleIds = grants[u.Login]
		out = append(out, pu)
	}
	return connect.NewResponse(&podiumv1.ListUsersResponse{Users: out}), nil
}

// SetUserRole replaces one login's role. The last owner cannot be demoted.
func (s *UserService) SetUserRole(
	ctx context.Context,
	req *connect.Request[podiumv1.SetUserRoleRequest],
) (*connect.Response[podiumv1.SetUserRoleResponse], error) {
	loginName := req.Msg.GetLogin()
	role := req.Msg.GetRole()
	before, err := s.store.GetUser(ctx, loginName)
	if err != nil {
		return nil, storeError(err)
	}
	user, err := s.store.AssignRole(ctx, loginName, role)
	if err != nil {
		return nil, storeError(err)
	}
	s.logger.InfoContext(ctx, "user role changed",
		"login", user.Login, "role", role, "was", before.Roles, "by", login(ctx))
	if err := s.store.Audit(ctx, login(ctx), store.ActionUserRoleSet, user.Login, map[string]any{
		"role": role,
		"was":  before.Roles,
	}); err != nil {
		s.logger.WarnContext(ctx, "audit user.role.set failed", "login", user.Login, "error", err)
	}
	pu := userToProto(user)
	if pu.CustomRoleIds, err = s.store.UserCustomRoleIDs(ctx, user.Login); err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&podiumv1.SetUserRoleResponse{User: pu}), nil
}

// ListRoles is owner, admin and member, then the custom roles by name, and the catalog of
// areas. Built-in counts come from users.roles: member is everybody recorded who is neither
// an owner nor an admin.
func (s *UserService) ListRoles(
	ctx context.Context,
	_ *connect.Request[podiumv1.ListRolesRequest],
) (*connect.Response[podiumv1.ListRolesResponse], error) {
	users, err := s.store.ListUsers(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	counts := map[string]int{}
	for _, u := range users {
		counts[store.CanonicalRole(u.Roles)]++
	}
	member, err := s.store.MemberRole(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	custom, err := s.store.ListCustomRoles(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	roles := append(store.BuiltinRoles(), member)
	roles = append(roles, custom...)
	out := make([]*podiumv1.Role, 0, len(roles))
	for _, r := range roles {
		switch {
		case r.ID == store.RoleMemberID:
			// Member is everybody's, whatever else they hold.
			r.MemberCount = len(users)
		case r.Builtin:
			r.MemberCount = counts[r.ID]
		}
		out = append(out, roleToProto(r))
	}
	areas := make([]*podiumv1.PermissionArea, 0, len(access.Catalog))
	for _, spec := range access.Catalog {
		levels := make([]string, 0, len(spec.Levels))
		for _, l := range spec.Levels {
			levels = append(levels, l.String())
		}
		areas = append(areas, &podiumv1.PermissionArea{Area: string(spec.Area), Levels: levels})
	}
	return connect.NewResponse(&podiumv1.ListRolesResponse{Roles: out, Areas: areas}), nil
}

// CreateRole adds a custom role.
func (s *UserService) CreateRole(
	ctx context.Context,
	req *connect.Request[podiumv1.CreateRoleRequest],
) (*connect.Response[podiumv1.CreateRoleResponse], error) {
	perms, err := access.FromStrings(req.Msg.GetPermissions())
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	role, err := s.store.CreateRole(ctx, login(ctx), req.Msg.GetName(), req.Msg.GetDescription(), perms)
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionRoleCreate, role.ID, map[string]any{"name": role.Name, "permissions": role.Permissions.Strings()})
	return connect.NewResponse(&podiumv1.CreateRoleResponse{Role: roleToProto(role)}), nil
}

// UpdateRole replaces a role's name, description and permissions.
func (s *UserService) UpdateRole(
	ctx context.Context,
	req *connect.Request[podiumv1.UpdateRoleRequest],
) (*connect.Response[podiumv1.UpdateRoleResponse], error) {
	perms, err := access.FromStrings(req.Msg.GetPermissions())
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	role, err := s.store.UpdateRole(ctx, login(ctx), req.Msg.GetId(), req.Msg.GetName(), req.Msg.GetDescription(), perms)
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionRoleUpdate, role.ID, map[string]any{"name": role.Name, "permissions": role.Permissions.Strings()})
	return connect.NewResponse(&podiumv1.UpdateRoleResponse{Role: roleToProto(role)}), nil
}

// DeleteRole removes a custom role from the organization and from everybody who held it.
func (s *UserService) DeleteRole(
	ctx context.Context,
	req *connect.Request[podiumv1.DeleteRoleRequest],
) (*connect.Response[podiumv1.DeleteRoleResponse], error) {
	// The name goes in the entry: once the role is gone, nothing else can say what it was.
	var name string
	if custom, err := s.store.ListCustomRoles(ctx); err == nil {
		for _, r := range custom {
			if r.ID == req.Msg.GetId() {
				name = r.Name
			}
		}
	}
	if err := s.store.DeleteRole(ctx, req.Msg.GetId()); err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionRoleDelete, req.Msg.GetId(), map[string]any{"name": name})
	return connect.NewResponse(&podiumv1.DeleteRoleResponse{}), nil
}

// SetUserCustomRoles replaces the custom roles one login holds.
func (s *UserService) SetUserCustomRoles(
	ctx context.Context,
	req *connect.Request[podiumv1.SetUserCustomRolesRequest],
) (*connect.Response[podiumv1.SetUserCustomRolesResponse], error) {
	target := req.Msg.GetLogin()
	before, err := s.store.UserCustomRoleIDs(ctx, target)
	if err != nil {
		return nil, storeError(err)
	}
	ids, err := s.store.SetUserCustomRoles(ctx, login(ctx), target, req.Msg.GetRoleIds())
	if err != nil {
		return nil, storeError(err)
	}
	user, err := s.store.GetUser(ctx, target)
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionUserCustomRolesSet, target, map[string]any{"roles": ids, "was": before})
	pu := userToProto(user)
	pu.CustomRoleIds = ids
	return connect.NewResponse(&podiumv1.SetUserCustomRolesResponse{User: pu}), nil
}

func (s *UserService) audit(ctx context.Context, action, subject string, details map[string]any) {
	if err := s.store.Audit(ctx, login(ctx), action, subject, details); err != nil {
		s.logger.WarnContext(ctx, "audit "+action+" failed", "subject", subject, "error", err)
	}
}

func roleToProto(r store.Role) *podiumv1.Role {
	out := &podiumv1.Role{
		Id:                  r.ID,
		Name:                r.Name,
		Description:         r.Description,
		Permissions:         r.Permissions.Strings(),
		Builtin:             r.Builtin,
		MemberCount:         int32(min(r.MemberCount, math.MaxInt32)),
		ServiceAccountCount: int32(min(r.ServiceAccountCount, math.MaxInt32)),
		UpdatedBy:           r.UpdatedBy,
	}
	if !r.UpdatedAt.IsZero() {
		out.UpdatedAt = timestamppb.New(r.UpdatedAt)
	}
	return out
}

func userToProto(u store.User) *podiumv1.User {
	return &podiumv1.User{
		Login:        u.Login,
		DisplayName:  u.DisplayName,
		Roles:        u.Roles,
		HostedDomain: u.HostedDomain,
		PictureUrl:   u.PictureURL,
		LastSeenAt:   timestamppb.New(u.LastSeenAt),
	}
}

// ListPlaybookAccess is every playbook somebody restricted or granted.
func (s *UserService) ListPlaybookAccess(
	ctx context.Context,
	_ *connect.Request[podiumv1.ListPlaybookAccessRequest],
) (*connect.Response[podiumv1.ListPlaybookAccessResponse], error) {
	rows, err := s.store.ListPlaybookAccess(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	out := make([]*podiumv1.PlaybookAccess, 0, len(rows))
	for _, a := range rows {
		out = append(out, playbookAccessToProto(a))
	}
	return connect.NewResponse(&podiumv1.ListPlaybookAccessResponse{Access: out}), nil
}

// SetPlaybookAccess replaces one playbook's rule.
func (s *UserService) SetPlaybookAccess(
	ctx context.Context,
	req *connect.Request[podiumv1.SetPlaybookAccessRequest],
) (*connect.Response[podiumv1.SetPlaybookAccessResponse], error) {
	in := req.Msg.GetAccess()
	if in == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("set playbook access: access is required"))
	}
	saved, err := s.store.SetPlaybookAccess(ctx, login(ctx), store.PlaybookAccess{
		Playbook: in.GetPlaybook(), Restricted: in.GetRestricted(), Grants: in.GetGrants(),
	})
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionPlaybookAccessSet, saved.Playbook, map[string]any{
		"restricted": saved.Restricted, "grants": saved.Grants,
	})
	return connect.NewResponse(&podiumv1.SetPlaybookAccessResponse{Access: playbookAccessToProto(saved)}), nil
}

// SetPlaybookOutsiders sets what one playbook does for somebody outside Podium, and as whom.
func (s *UserService) SetPlaybookOutsiders(
	ctx context.Context,
	req *connect.Request[podiumv1.SetPlaybookOutsidersRequest],
) (*connect.Response[podiumv1.SetPlaybookOutsidersResponse], error) {
	saved, err := s.store.SetPlaybookOutsiders(ctx, login(ctx), req.Msg.GetPlaybook(), req.Msg.GetOutsiders(), req.Msg.GetRunAs())
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionPlaybookOutsidersSet, saved.Playbook, map[string]any{
		"outsiders": saved.Outsiders, "run_as": saved.RunAs,
	})
	return connect.NewResponse(&podiumv1.SetPlaybookOutsidersResponse{Access: playbookAccessToProto(saved)}), nil
}

// GetPlaybookScope is which playbooks one login may run, for the conductor alone: it decides
// what a turn may run on every surface, and nobody else needs another person's answer.
func (s *UserService) GetPlaybookScope(
	ctx context.Context,
	req *connect.Request[podiumv1.GetPlaybookScopeRequest],
) (*connect.Response[podiumv1.GetPlaybookScopeResponse], error) {
	if id, ok := transport.From(ctx); !ok || id.Kind != transport.KindAgent {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("only the conductor asks what somebody may run"))
	}
	if !s.gate.rolesEnforced(ctx) {
		if req.Msg.GetLogin() == "" {
			// Nobody has a role here, but a Slack or Linear speaker is still outside Podium,
			// and what an admin chose for them holds.
			scope, err := s.store.OutsiderRulesScope(ctx)
			if err != nil {
				return nil, storeError(err)
			}
			return connect.NewResponse(&podiumv1.GetPlaybookScopeResponse{Scope: playbookScopeToProto(scope)}), nil
		}
		return connect.NewResponse(&podiumv1.GetPlaybookScopeResponse{Scope: &podiumv1.PlaybookScope{All: true}}), nil
	}
	scope, err := s.store.UserPlaybookScope(ctx, req.Msg.GetLogin())
	if err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&podiumv1.GetPlaybookScopeResponse{Scope: playbookScopeToProto(scope)}), nil
}

func playbookScopeToProto(scope store.PlaybookScope) *podiumv1.PlaybookScope {
	return &podiumv1.PlaybookScope{
		All: scope.All, Restricted: scope.Restricted, Usable: scope.Usable, Editable: scope.Editable,
		RunAs: scope.RunAs,
	}
}

func playbookAccessToProto(a store.PlaybookAccess) *podiumv1.PlaybookAccess {
	return &podiumv1.PlaybookAccess{
		Playbook: a.Playbook, Restricted: a.Restricted, Grants: a.Grants, Outsiders: a.Outsiders, RunAs: a.RunAs,
	}
}
