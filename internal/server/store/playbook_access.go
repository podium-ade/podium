package store

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"

	"github.com/podium-ade/podium/internal/server/store/db"
)

// Playbook grant levels, as role_playbooks stores them.
const (
	PlaybookUse  = "use"
	PlaybookEdit = "edit"
)

// PlaybookAccess is one playbook's rule: whether it is restricted, and what each role that
// names it may do with it. A playbook nobody restricted has Restricted false; grants on it
// wait, and apply once it is restricted.
type PlaybookAccess struct {
	Playbook   string
	Restricted bool
	// Grants is role id to PlaybookUse or PlaybookEdit.
	Grants map[string]string
}

// PlaybookScope is which playbooks one login may run. Owners and admins run every playbook
// (All). Anybody else runs every playbook that is not Restricted, and the restricted ones in
// Usable; they change the ones in Editable, if their roles also give playbooks:edit.
type PlaybookScope struct {
	All        bool
	Restricted []string
	Usable     []string
	Editable   []string
}

// MayUse reports whether the scope runs playbook.
func (p PlaybookScope) MayUse(playbook string) bool {
	return p.All || !slices.Contains(p.Restricted, playbook) || slices.Contains(p.Usable, playbook)
}

// Hidden is the restricted playbooks the scope may not use: whose chats, tasks and
// artifacts it does not see.
func (p PlaybookScope) Hidden() []string {
	if p.All {
		return nil
	}
	var out []string
	for _, name := range p.Restricted {
		if !slices.Contains(p.Usable, name) {
			out = append(out, name)
		}
	}
	return out
}

// ListPlaybookAccess is every playbook somebody restricted or granted, by name.
func (s *Store) ListPlaybookAccess(ctx context.Context) ([]PlaybookAccess, error) {
	restricted, err := s.q.ListRestrictedPlaybooks(ctx)
	if err != nil {
		return nil, fmt.Errorf("list restricted playbooks: %w", err)
	}
	grants, err := s.q.ListRolePlaybooks(ctx)
	if err != nil {
		return nil, fmt.Errorf("list playbook grants: %w", err)
	}
	by := map[string]*PlaybookAccess{}
	get := func(name string) *PlaybookAccess {
		if a, ok := by[name]; ok {
			return a
		}
		a := &PlaybookAccess{Playbook: name, Grants: map[string]string{}}
		by[name] = a
		return a
	}
	for _, name := range restricted {
		get(name).Restricted = true
	}
	for _, g := range grants {
		get(g.Playbook).Grants[g.RoleID] = g.Level
	}
	out := make([]PlaybookAccess, 0, len(by))
	for _, a := range by {
		out = append(out, *a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Playbook < out[j].Playbook })
	return out, nil
}

// SetPlaybookAccess replaces one playbook's rule: restricted or open to everybody, and the
// roles that may use or edit it. Every role must be a custom role that exists.
func (s *Store) SetPlaybookAccess(ctx context.Context, actor string, in PlaybookAccess) (PlaybookAccess, error) {
	name := strings.TrimSpace(in.Playbook)
	if name == "" || len(name) > 200 {
		return PlaybookAccess{}, fmt.Errorf("%w: a playbook name is 1 to 200 characters", ErrInvalidArgument)
	}
	grants := map[string]string{}
	for roleID, level := range in.Grants {
		switch roleID {
		case RoleOwner, RoleAdmin:
			return PlaybookAccess{}, fmt.Errorf("%w: owners and admins run every playbook already", ErrInvalidArgument)
		case RoleMemberID:
			return PlaybookAccess{}, fmt.Errorf("%w: a playbook everybody may run is one left open", ErrInvalidArgument)
		}
		switch level {
		case PlaybookUse, PlaybookEdit:
			grants[roleID] = level
		case "", "none":
		default:
			return PlaybookAccess{}, fmt.Errorf("%w: %q is not use or edit", ErrInvalidArgument, level)
		}
	}
	err := s.inTx(ctx, func(q *db.Queries) error {
		for roleID := range grants {
			if _, err := q.GetRole(ctx, roleID); err != nil {
				if noRows(err) {
					return fmt.Errorf("role %s: %w", roleID, ErrNotFound)
				}
				return fmt.Errorf("select role %s: %w", roleID, err)
			}
		}
		if in.Restricted {
			if err := q.RestrictPlaybook(ctx, db.RestrictPlaybookParams{Playbook: name, Actor: actor}); err != nil {
				return fmt.Errorf("restrict %s: %w", name, err)
			}
		} else if err := q.OpenPlaybook(ctx, name); err != nil {
			return fmt.Errorf("open %s: %w", name, err)
		}
		if err := q.DeletePlaybookGrants(ctx, name); err != nil {
			return fmt.Errorf("clear grants on %s: %w", name, err)
		}
		for roleID, level := range grants {
			if err := q.InsertPlaybookGrant(ctx, db.InsertPlaybookGrantParams{RoleID: roleID, Playbook: name, Level: level}); err != nil {
				return fmt.Errorf("grant %s on %s: %w", roleID, name, err)
			}
		}
		return nil
	})
	if err != nil {
		return PlaybookAccess{}, err
	}
	return PlaybookAccess{Playbook: name, Restricted: in.Restricted, Grants: grants}, nil
}

// UserPlaybookScope is which playbooks login may run: every playbook for an owner or admin,
// and for anybody else the open ones and the restricted ones their custom roles name. An
// empty login is somebody outside Podium, who runs only the open ones.
func (s *Store) UserPlaybookScope(ctx context.Context, login string) (PlaybookScope, error) {
	if login != "" {
		user, err := s.GetUser(ctx, login)
		if err == nil {
			if b := CanonicalRole(user.Roles); b == RoleOwner || b == RoleAdmin {
				return PlaybookScope{All: true}, nil
			}
		}
	}
	restricted, err := s.q.ListRestrictedPlaybooks(ctx)
	if err != nil {
		return PlaybookScope{}, fmt.Errorf("list restricted playbooks: %w", err)
	}
	scope := PlaybookScope{Restricted: restricted}
	if login == "" {
		return scope, nil
	}
	grants, err := s.q.PlaybookGrantsForLogin(ctx, login)
	if err != nil {
		return PlaybookScope{}, fmt.Errorf("playbook grants of %s: %w", login, err)
	}
	for _, g := range grants {
		if !slices.Contains(restricted, g.Playbook) {
			continue
		}
		if !slices.Contains(scope.Usable, g.Playbook) {
			scope.Usable = append(scope.Usable, g.Playbook)
		}
		if g.Level == PlaybookEdit && !slices.Contains(scope.Editable, g.Playbook) {
			scope.Editable = append(scope.Editable, g.Playbook)
		}
	}
	sort.Strings(scope.Usable)
	sort.Strings(scope.Editable)
	return scope, nil
}
