//go:build integration

package store

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/access"
)

func TestServiceAccountIsAnIdentityThatIsNotAPerson(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	_, err := s.UpsertUser(ctx, "maya@acme.com", "Maya")
	require.NoError(t, err)

	_, err = s.CreateServiceAccount(ctx, "rosa@acme.com", "Ops Bot", "", "maya@acme.com")
	require.ErrorIs(t, err, ErrInvalidArgument, "a name is a lowercase handle")
	_, err = s.CreateServiceAccount(ctx, "rosa@acme.com", "ops-bot", "", "nobody@acme.com")
	require.ErrorIs(t, err, ErrInvalidArgument, "its owner is somebody Podium knows")
	_, err = s.CreateServiceAccount(ctx, "rosa@acme.com", "ops-bot", "", "")
	require.ErrorIs(t, err, ErrInvalidArgument, "it has an owner")

	bot, err := s.CreateServiceAccount(ctx, "rosa@acme.com", "ops-bot", " Incident triage ", "maya@acme.com")
	require.NoError(t, err)
	require.Equal(t, "service:ops-bot", bot.Login)
	require.Equal(t, "Incident triage", bot.Description)
	require.Equal(t, "maya@acme.com", bot.Owner)

	_, err = s.CreateServiceAccount(ctx, "rosa@acme.com", "ops-bot", "", "maya@acme.com")
	require.ErrorIs(t, err, ErrServiceAccountNameTaken)
	_, err = s.CreateServiceAccount(ctx, "rosa@acme.com", "eng-bot", "", bot.Login)
	require.ErrorIs(t, err, ErrInvalidArgument, "a service account does not own another")

	// It is not a person: Members does not list it, and it cannot sign in or be made an admin.
	people, err := s.ListUsers(ctx)
	require.NoError(t, err)
	require.Len(t, people, 1)
	require.Equal(t, "maya@acme.com", people[0].Login)
	_, err = s.CreateSession(ctx, bot.Login, time.Hour)
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.UpsertUser(ctx, bot.Login, "impostor")
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.AssignRole(ctx, bot.Login, RoleAdmin)
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.GetServiceAccount(ctx, "maya@acme.com")
	require.ErrorIs(t, err, ErrNotFound, "a person is not a service account")

	// It has what its custom roles give and nothing else: Member is everybody's, not its.
	got, err := s.UserAccess(ctx, bot.Login)
	require.NoError(t, err)
	require.Equal(t, RoleService, got.Builtin)
	require.Empty(t, got.Permissions)
	_, err = s.UpdateRole(ctx, "rosa@acme.com", RoleMemberID, "", "", access.Permissions{access.Chat: access.Edit})
	require.NoError(t, err)
	ops, err := s.CreateRole(ctx, "rosa@acme.com", "Ops", "", access.Permissions{access.Tasks: access.View})
	require.NoError(t, err)
	_, err = s.SetUserCustomRoles(ctx, "rosa@acme.com", bot.Login, []string{ops.ID})
	require.NoError(t, err)
	got, err = s.UserAccess(ctx, bot.Login)
	require.NoError(t, err)
	require.Equal(t, access.Permissions{access.Tasks: access.View}, got.Permissions)

	// A restricted playbook is its to run only through a role, like anybody's.
	_, err = s.SetPlaybookAccess(ctx, "rosa@acme.com", PlaybookAccess{
		Playbook: "incident-triage", Restricted: true, Grants: map[string]string{ops.ID: PlaybookUse},
	})
	require.NoError(t, err)
	scope, err := s.UserPlaybookScope(ctx, bot.Login)
	require.NoError(t, err)
	require.True(t, scope.MayUse("incident-triage"))

	_, err = s.UpdateServiceAccount(ctx, "rosa@acme.com", bot.Login, "Pages ops", "rosa@acme.com")
	require.ErrorIs(t, err, ErrInvalidArgument, "rosa has never signed in, so cannot own it")
	_, err = s.UpsertUser(ctx, "rosa@acme.com", "Rosa")
	require.NoError(t, err)
	moved, err := s.UpdateServiceAccount(ctx, "rosa@acme.com", bot.Login, "Pages ops", "rosa@acme.com")
	require.NoError(t, err)
	require.Equal(t, "rosa@acme.com", moved.Owner)
	require.Equal(t, "Pages ops", moved.Description)
	require.Equal(t, "ops-bot", moved.Name, "the name is the login and stays")

	// Deleting it takes its grants and its personal secrets with it, and nobody else's.
	for _, owner := range []string{bot.Login, "maya@acme.com"} {
		_, err = s.UpsertSecret(ctx, Secret{
			Scope: SecretScopePersonal, Owner: owner, Name: "LINEAR_API_KEY",
			Ciphertext: []byte{1}, Nonce: []byte{2}, KeyID: "k1", CreatedBy: "rosa@acme.com",
		})
		require.NoError(t, err)
	}
	require.NoError(t, s.DeleteServiceAccount(ctx, bot.Login))
	_, err = s.GetServiceAccount(ctx, bot.Login)
	require.ErrorIs(t, err, ErrNotFound)
	_, err = s.GetScopedSecret(ctx, SecretScopePersonal, bot.Login, "LINEAR_API_KEY")
	require.ErrorIs(t, err, ErrNotFound)
	_, err = s.GetScopedSecret(ctx, SecretScopePersonal, "maya@acme.com", "LINEAR_API_KEY")
	require.NoError(t, err)
	ids, err := s.UserCustomRoleIDs(ctx, bot.Login)
	require.NoError(t, err)
	require.Empty(t, ids)
	require.ErrorIs(t, s.DeleteServiceAccount(ctx, bot.Login), ErrNotFound)
	require.ErrorIs(t, s.DeleteServiceAccount(ctx, "maya@acme.com"), ErrNotFound, "a person is never deleted here")

	accounts, err := s.ListServiceAccounts(ctx)
	require.NoError(t, err)
	require.Empty(t, accounts)
}
