package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/access"
	"github.com/podium-ade/podium/internal/server/store/db"
)

// RoleMemberID is the id of the built-in Member role, the one built-in role whose
// permissions an organization may change. Owner and admin are RoleOwner and RoleAdmin.
const RoleMemberID = RoleMember

// ErrRoleNameTaken is CreateRole or UpdateRole naming a role the way another is already
// named, without regard to case, or the way a built-in role is.
var ErrRoleNameTaken = errors.New("store: a role with that name exists")

// Role is a set of permissions people can hold. Builtin is true for owner, admin and member.
type Role struct {
	ID          string
	Name        string
	Description string
	Permissions access.Permissions
	Builtin     bool
	// MemberCount is how many people hold the role. ListRoles fills it for custom roles; the
	// built-in counts come from users.roles, which the API counts.
	MemberCount int
	// ServiceAccountCount is how many service accounts hold the role. Only a custom role can
	// be held by one.
	ServiceAccountCount int
	UpdatedBy           string
	UpdatedAt           time.Time
}

// Access is what one login may do: their built-in role and the permissions all their roles
// give together.
type Access struct {
	Builtin     string
	Permissions access.Permissions
}

// IsOwner reports whether the login holds the built-in owner role.
func (a Access) IsOwner() bool { return a.Builtin == RoleOwner }

// IsAdmin reports whether the login holds the built-in admin or owner role.
func (a Access) IsAdmin() bool { return a.Builtin == RoleOwner || a.Builtin == RoleAdmin }

// BuiltinRoles are owner and admin as the Roles screen lists them. Their permissions are
// fixed: everything.
func BuiltinRoles() []Role {
	return []Role{
		{ID: RoleOwner, Name: "Owner", Description: "Everything, including people and roles.", Permissions: access.Full(), Builtin: true},
		{ID: RoleAdmin, Name: "Admin", Description: "Everything except people and roles, and every playbook.", Permissions: access.Full(), Builtin: true},
	}
}

const memberDescription = "What everybody signed in gets, before any other role."

// MemberRole is the built-in Member role: the organization's own permissions for it when
// it has set some, and access.DefaultMember otherwise.
func (s *Store) MemberRole(ctx context.Context) (Role, error) {
	row, err := s.q.GetRole(ctx, RoleMemberID)
	if noRows(err) {
		return Role{ID: RoleMemberID, Name: "Member", Description: memberDescription, Permissions: access.DefaultMember(), Builtin: true}, nil
	}
	if err != nil {
		return Role{}, fmt.Errorf("select the member role: %w", err)
	}
	r := roleFromRow(row.ID, row.Name, row.Description, row.Permissions, row.UpdatedBy, row.UpdatedAt)
	r.Builtin = true
	return r, nil
}

// ListCustomRoles is every role the organization defined, by name, each with how many
// people hold it. The stored member row is not one of them.
func (s *Store) ListCustomRoles(ctx context.Context) ([]Role, error) {
	rows, err := s.q.ListRoles(ctx)
	if err != nil {
		return nil, fmt.Errorf("list roles: %w", err)
	}
	out := make([]Role, 0, len(rows))
	for _, row := range rows {
		if row.ID == RoleMemberID {
			continue
		}
		r := roleFromRow(row.ID, row.Name, row.Description, row.Permissions, row.UpdatedBy, row.UpdatedAt)
		r.MemberCount = int(row.MemberCount)
		r.ServiceAccountCount = int(row.ServiceAccountCount)
		out = append(out, r)
	}
	return out, nil
}

// CreateRole adds a custom role.
func (s *Store) CreateRole(ctx context.Context, actor, name, description string, perms access.Permissions) (Role, error) {
	name, description, raw, err := cleanRole(name, description, perms, false)
	if err != nil {
		return Role{}, err
	}
	id, err := newRoleID()
	if err != nil {
		return Role{}, err
	}
	row, err := s.q.InsertRole(ctx, db.InsertRoleParams{ID: id, Name: name, Description: description, Permissions: raw, Actor: actor})
	if isUniqueViolation(err) {
		return Role{}, fmt.Errorf("create role %q: %w", name, ErrRoleNameTaken)
	}
	if err != nil {
		return Role{}, fmt.Errorf("create role %q: %w", name, err)
	}
	return roleFromRow(row.ID, row.Name, row.Description, row.Permissions, row.UpdatedBy, row.UpdatedAt), nil
}

// UpdateRole replaces a role's name, description and permissions. For the member role only
// the permissions change: its name and description are the product's.
func (s *Store) UpdateRole(ctx context.Context, actor, id, name, description string, perms access.Permissions) (Role, error) {
	switch id {
	case RoleOwner, RoleAdmin:
		return Role{}, fmt.Errorf("%w: the %s role holds everything and cannot be changed", ErrInvalidArgument, id)
	case RoleMemberID:
		_, _, raw, err := cleanRole("Member", memberDescription, perms, true)
		if err != nil {
			return Role{}, err
		}
		row, err := s.q.UpsertRole(ctx, db.UpsertRoleParams{ID: RoleMemberID, Name: "Member", Description: memberDescription, Permissions: raw, Actor: actor})
		if err != nil {
			return Role{}, fmt.Errorf("update the member role: %w", err)
		}
		r := roleFromRow(row.ID, row.Name, row.Description, row.Permissions, row.UpdatedBy, row.UpdatedAt)
		r.Builtin = true
		return r, nil
	}
	name, description, raw, err := cleanRole(name, description, perms, false)
	if err != nil {
		return Role{}, err
	}
	row, err := s.q.UpdateRole(ctx, db.UpdateRoleParams{ID: id, Name: name, Description: description, Permissions: raw, Actor: actor})
	if noRows(err) {
		return Role{}, fmt.Errorf("role %s: %w", id, ErrNotFound)
	}
	if isUniqueViolation(err) {
		return Role{}, fmt.Errorf("rename role %s to %q: %w", id, name, ErrRoleNameTaken)
	}
	if err != nil {
		return Role{}, fmt.Errorf("update role %s: %w", id, err)
	}
	return roleFromRow(row.ID, row.Name, row.Description, row.Permissions, row.UpdatedBy, row.UpdatedAt), nil
}

// DeleteRole removes a custom role and takes it from everybody who held it.
func (s *Store) DeleteRole(ctx context.Context, id string) error {
	switch id {
	case RoleOwner, RoleAdmin, RoleMemberID:
		return fmt.Errorf("%w: built-in roles cannot be deleted", ErrInvalidArgument)
	}
	n, err := s.q.DeleteRole(ctx, id)
	if err != nil {
		return fmt.Errorf("delete role %s: %w", id, err)
	}
	if n == 0 {
		return fmt.Errorf("role %s: %w", id, ErrNotFound)
	}
	return nil
}

// SetUserCustomRoles replaces the custom roles a login holds with exactly roleIDs. Every id
// must be a custom role that exists; a built-in role is set with AssignRole.
func (s *Store) SetUserCustomRoles(ctx context.Context, actor, login string, roleIDs []string) ([]string, error) {
	if login == "" {
		return nil, fmt.Errorf("%w: login is required", ErrInvalidArgument)
	}
	seen := map[string]bool{}
	ids := make([]string, 0, len(roleIDs))
	for _, id := range roleIDs {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		switch id {
		case RoleOwner, RoleAdmin, RoleMemberID:
			return nil, fmt.Errorf("%w: %s is a built-in role", ErrInvalidArgument, id)
		}
		seen[id] = true
		ids = append(ids, id)
	}
	err := s.inTx(ctx, func(q *db.Queries) error {
		if _, err := q.GetUser(ctx, login); err != nil {
			if noRows(err) {
				return fmt.Errorf("user %s: %w", login, ErrNotFound)
			}
			return fmt.Errorf("select user %s: %w", login, err)
		}
		for _, id := range ids {
			if _, err := q.GetRole(ctx, id); err != nil {
				if noRows(err) {
					return fmt.Errorf("role %s: %w", id, ErrNotFound)
				}
				return fmt.Errorf("select role %s: %w", id, err)
			}
		}
		if err := q.DeleteUserRoles(ctx, login); err != nil {
			return fmt.Errorf("clear roles of %s: %w", login, err)
		}
		for _, id := range ids {
			if err := q.InsertUserRole(ctx, db.InsertUserRoleParams{Login: login, RoleID: id, Actor: actor}); err != nil {
				return fmt.Errorf("grant %s to %s: %w", id, login, err)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return ids, nil
}

// UserRoleGrants is every login's custom role ids, for the Members screen.
func (s *Store) UserRoleGrants(ctx context.Context) (map[string][]string, error) {
	rows, err := s.q.ListUserRoleGrants(ctx)
	if err != nil {
		return nil, fmt.Errorf("list role grants: %w", err)
	}
	out := map[string][]string{}
	for _, row := range rows {
		out[row.Login] = append(out[row.Login], row.RoleID)
	}
	return out, nil
}

// UserCustomRoleIDs is the custom roles one login holds.
func (s *Store) UserCustomRoleIDs(ctx context.Context, login string) ([]string, error) {
	ids, err := s.q.ListRoleIDsForLogin(ctx, login)
	if err != nil {
		return nil, fmt.Errorf("list roles of %s: %w", login, err)
	}
	return ids, nil
}

// UserAccess is what login may do. An owner or admin holds everything. Anybody else holds
// the member role's permissions and every custom role's on top. A login that was never
// recorded is a member with no custom roles, as RestrictRBAC has always treated one.
func (s *Store) UserAccess(ctx context.Context, login string) (Access, error) {
	var roles []string
	if user, err := s.GetUser(ctx, login); err == nil {
		roles = user.Roles
	} else if !errors.Is(err, ErrNotFound) {
		return Access{}, err
	}
	builtin := CanonicalRole(roles)
	if builtin == RoleOwner || builtin == RoleAdmin {
		return Access{Builtin: builtin, Permissions: access.Full()}, nil
	}
	// A service account is not a member: it has what its custom roles give and nothing else.
	service := IsServiceAccountLogin(login)
	if service {
		builtin = RoleService
	}
	rows, err := s.q.PermissionsForLogin(ctx, login)
	if err != nil {
		return Access{}, fmt.Errorf("permissions of %s: %w", login, err)
	}
	perms := access.Permissions{}
	member := false
	for _, row := range rows {
		if row.ID == RoleMemberID {
			member = true
			if service {
				continue
			}
		}
		perms.Add(decodePermissions(row.Permissions))
	}
	if !member && !service {
		perms.Add(access.DefaultMember())
	}
	return Access{Builtin: builtin, Permissions: perms}, nil
}

func cleanRole(name, description string, perms access.Permissions, builtin bool) (string, string, []byte, error) {
	name = strings.TrimSpace(name)
	description = strings.TrimSpace(description)
	if name == "" || len([]rune(name)) > 40 {
		return "", "", nil, fmt.Errorf("%w: a role's name is 1 to 40 characters", ErrInvalidArgument)
	}
	if len([]rune(description)) > 200 {
		return "", "", nil, fmt.Errorf("%w: a role's description is at most 200 characters", ErrInvalidArgument)
	}
	switch strings.ToLower(name) {
	case RoleOwner, RoleAdmin, RoleMember:
		if !builtin {
			return "", "", nil, fmt.Errorf("%w: %q is a built-in role", ErrRoleNameTaken, name)
		}
	}
	checked, err := access.FromStrings(perms.Strings())
	if err != nil {
		return "", "", nil, fmt.Errorf("%w: %v", ErrInvalidArgument, err)
	}
	raw, err := json.Marshal(nonNone(checked))
	if err != nil {
		return "", "", nil, fmt.Errorf("encode permissions: %w", err)
	}
	return name, description, raw, nil
}

func nonNone(p access.Permissions) map[string]string {
	out := map[string]string{}
	for a, l := range p {
		if l != access.None {
			out[string(a)] = l.String()
		}
	}
	return out
}

// decodePermissions reads a stored role leniently: an area the catalog no longer has, or a
// level it no longer offers there, is dropped rather than failing everybody's sign-in.
func decodePermissions(raw []byte) access.Permissions {
	var stored map[string]string
	if err := json.Unmarshal(raw, &stored); err != nil {
		return access.Permissions{}
	}
	out := access.Permissions{}
	for name, levelName := range stored {
		p, err := access.FromStrings(map[string]string{name: levelName})
		if err != nil {
			continue
		}
		out.Add(p)
	}
	return out
}

func roleFromRow(id, name, description string, raw []byte, updatedBy string, updatedAt time.Time) Role {
	return Role{
		ID: id, Name: name, Description: description, Permissions: decodePermissions(raw),
		UpdatedBy: updatedBy, UpdatedAt: updatedAt.UTC(),
	}
}

func newRoleID() (string, error) {
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("role id: %w", err)
	}
	return "role_" + hex.EncodeToString(b[:]), nil
}
