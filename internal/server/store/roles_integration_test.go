//go:build integration

package store

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/access"
)

func TestCustomRolesAddToMember(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	_, err := s.UpsertUser(ctx, "maya@acme.com", "Maya")
	require.NoError(t, err)

	// Nobody has changed Member yet: a person holds its defaults.
	got, err := s.UserAccess(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.Equal(t, RoleMember, got.Builtin)
	require.Equal(t, access.DefaultMember(), got.Permissions)

	ops, err := s.CreateRole(ctx, "rosa@acme.com", " Ops ", "Billing and incidents",
		access.Permissions{access.Compute: access.Edit, access.Connections: access.Edit})
	require.NoError(t, err)
	require.Equal(t, "Ops", ops.Name)
	require.Contains(t, ops.ID, "role_")

	_, err = s.CreateRole(ctx, "rosa@acme.com", "ops", "", nil)
	require.ErrorIs(t, err, ErrRoleNameTaken, "names do not differ by case")
	_, err = s.CreateRole(ctx, "rosa@acme.com", "Admin", "", nil)
	require.ErrorIs(t, err, ErrRoleNameTaken, "nor take a built-in role's")

	ids, err := s.SetUserCustomRoles(ctx, "rosa@acme.com", "maya@acme.com", []string{ops.ID, ops.ID})
	require.NoError(t, err)
	require.Equal(t, []string{ops.ID}, ids)

	got, err = s.UserAccess(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.Equal(t, access.Edit, got.Permissions[access.Compute], "the role adds")
	require.Equal(t, access.Edit, got.Permissions[access.Connections])
	require.Equal(t, access.Edit, got.Permissions[access.Tasks], "Member's defaults stay")

	// Narrowing Member narrows everybody, but never takes away what a role adds.
	_, err = s.UpdateRole(ctx, "rosa@acme.com", RoleMemberID, "ignored", "ignored", access.Permissions{access.Chat: access.Edit})
	require.NoError(t, err)
	got, err = s.UserAccess(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.Equal(t, access.Permissions{access.Chat: access.Edit, access.Compute: access.Edit, access.Connections: access.Edit}, got.Permissions)
	member, err := s.MemberRole(ctx)
	require.NoError(t, err)
	require.Equal(t, "Member", member.Name, "Member keeps its own name")

	roles, err := s.ListCustomRoles(ctx)
	require.NoError(t, err)
	require.Len(t, roles, 1, "the stored Member row is not a custom role")
	require.Equal(t, 1, roles[0].MemberCount)

	require.NoError(t, s.DeleteRole(ctx, ops.ID))
	got, err = s.UserAccess(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.Equal(t, access.Permissions{access.Chat: access.Edit}, got.Permissions, "deleting a role takes it from everybody")
	require.ErrorIs(t, s.DeleteRole(ctx, RoleMemberID), ErrInvalidArgument)
}

func TestOwnersAndAdminsHoldEverything(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	_, err := s.UpsertUser(ctx, "alice@acme.com", "Alice")
	require.NoError(t, err)
	_, err = s.SetUserRoles(ctx, "alice@acme.com", []string{RoleAdmin})
	require.NoError(t, err)
	_, err = s.UpdateRole(ctx, "alice@acme.com", RoleMemberID, "", "", access.Permissions{})
	require.NoError(t, err)

	got, err := s.UserAccess(ctx, "alice@acme.com")
	require.NoError(t, err)
	require.True(t, got.IsAdmin())
	require.False(t, got.IsOwner())
	require.Equal(t, access.Full(), got.Permissions, "an empty Member does not touch an admin")

	_, err = s.UpdateRole(ctx, "alice@acme.com", RoleAdmin, "Admin", "", nil)
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.SetUserCustomRoles(ctx, "alice@acme.com", "alice@acme.com", []string{RoleOwner})
	require.ErrorIs(t, err, ErrInvalidArgument, "a built-in role is not granted this way")
	_, err = s.SetUserCustomRoles(ctx, "alice@acme.com", "alice@acme.com", []string{"role_missing"})
	require.ErrorIs(t, err, ErrNotFound)
	_, err = s.SetUserCustomRoles(ctx, "alice@acme.com", "nobody@acme.com", nil)
	require.ErrorIs(t, err, ErrNotFound)
}

func TestAStoredRoleSurvivesAnAreaThatNoLongerExists(t *testing.T) {
	require.Equal(t, access.Permissions{access.Tasks: access.View},
		decodePermissions([]byte(`{"tasks":"view","retired":"edit","members":"edit"}`)),
		"an unknown area, and a level an area no longer offers, are dropped rather than failing sign-in")
}
