//go:build integration

package store

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/access"
)

func TestARestrictedPlaybookIsItsRolesAndTheAdmins(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	for _, login := range []string{"maya@acme.com", "dev@acme.com", "lena@acme.com"} {
		_, err := s.UpsertUser(ctx, login, "")
		require.NoError(t, err)
	}
	_, err := s.SetUserRoles(ctx, "lena@acme.com", []string{RoleAdmin})
	require.NoError(t, err)
	ops, err := s.CreateRole(ctx, "rosa@acme.com", "Ops", "", access.Permissions{})
	require.NoError(t, err)
	_, err = s.SetUserCustomRoles(ctx, "rosa@acme.com", "maya@acme.com", []string{ops.ID})
	require.NoError(t, err)

	// Nothing restricted: everybody runs everything, and a grant waits.
	_, err = s.SetPlaybookAccess(ctx, "lena@acme.com", PlaybookAccess{
		Playbook: "billing", Grants: map[string]string{ops.ID: PlaybookEdit},
	})
	require.NoError(t, err)
	dev, err := s.UserPlaybookScope(ctx, "dev@acme.com")
	require.NoError(t, err)
	require.True(t, dev.MayUse("billing"))

	_, err = s.SetPlaybookAccess(ctx, "lena@acme.com", PlaybookAccess{
		Playbook: "billing", Restricted: true, Grants: map[string]string{ops.ID: PlaybookUse},
	})
	require.NoError(t, err)

	maya, err := s.UserPlaybookScope(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.True(t, maya.MayUse("billing"))
	require.Empty(t, maya.Editable, "the save replaced edit with use")
	require.True(t, maya.MayUse("general"))

	dev, err = s.UserPlaybookScope(ctx, "dev@acme.com")
	require.NoError(t, err)
	require.False(t, dev.MayUse("billing"))
	require.Equal(t, []string{"billing"}, dev.Hidden())

	outsider, err := s.UserPlaybookScope(ctx, "")
	require.NoError(t, err)
	require.False(t, outsider.MayUse("billing"))

	lena, err := s.UserPlaybookScope(ctx, "lena@acme.com")
	require.NoError(t, err)
	require.True(t, lena.All)

	list, err := s.ListPlaybookAccess(ctx)
	require.NoError(t, err)
	require.Equal(t, []PlaybookAccess{{Playbook: "billing", Restricted: true, Grants: map[string]string{ops.ID: PlaybookUse}}}, list)

	_, err = s.SetPlaybookAccess(ctx, "lena@acme.com", PlaybookAccess{Playbook: "billing", Grants: map[string]string{RoleMemberID: PlaybookUse}})
	require.ErrorIs(t, err, ErrInvalidArgument, "everybody is an open playbook, not a grant to Member")
	_, err = s.SetPlaybookAccess(ctx, "lena@acme.com", PlaybookAccess{Playbook: "billing", Grants: map[string]string{"role_missing": PlaybookUse}})
	require.ErrorIs(t, err, ErrNotFound)

	// Deleting the role takes its grants with it.
	require.NoError(t, s.DeleteRole(ctx, ops.ID))
	maya, err = s.UserPlaybookScope(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.False(t, maya.MayUse("billing"))
}

func TestAHiddenPlaybooksTasksAreLeftOutOfTheList(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	mine, err := s.CreateTask(ctx, NewTask{Spec: testSpec(), RequestedBy: "dev@acme.com"})
	require.NoError(t, err)
	general, err := s.CreateTask(ctx, NewTask{Spec: testSpec(), RequestedBy: "agent", Playbook: "general"})
	require.NoError(t, err)
	billing, err := s.CreateTask(ctx, NewTask{Spec: testSpec(), RequestedBy: "agent", Playbook: "billing"})
	require.NoError(t, err)
	require.Equal(t, "billing", billing.Playbook)

	ids := func(f Filter) []string {
		tasks, _, err := s.ListTasks(ctx, f, Page{})
		require.NoError(t, err)
		var out []string
		for _, task := range tasks {
			out = append(out, task.ID)
		}
		return out
	}
	require.ElementsMatch(t, []string{mine.ID, general.ID, billing.ID}, ids(Filter{}), "nil hides nothing")
	require.ElementsMatch(t, []string{mine.ID, general.ID}, ids(Filter{HiddenPlaybooks: []string{"billing"}}))
}

func TestAPlaybooksOutsiderRuleSaysWhatSomebodyOutsidePodiumRunsAndAsWhom(t *testing.T) {
	ctx := t.Context()
	s := newStore(t)
	_, err := s.UpsertUser(ctx, "maya@acme.com", "Maya")
	require.NoError(t, err)
	bot, err := s.CreateServiceAccount(ctx, "rosa@acme.com", "ops-bot", "", "maya@acme.com")
	require.NoError(t, err)

	// Restricted "billing", open "general", "triage" and "notes".
	_, err = s.SetPlaybookAccess(ctx, "rosa@acme.com", PlaybookAccess{Playbook: "billing", Restricted: true})
	require.NoError(t, err)
	outsider, err := s.UserPlaybookScope(ctx, "")
	require.NoError(t, err)
	require.True(t, outsider.MayUse("general"), "by default the open ones, as before")
	require.False(t, outsider.MayUse("billing"))

	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "notes", OutsidersRefuse, "")
	require.NoError(t, err)
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "billing", OutsidersService, bot.Login)
	require.NoError(t, err)
	got, err := s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "triage", OutsidersPodium, "")
	require.NoError(t, err)
	require.Equal(t, OutsidersPodium, got.Outsiders)
	require.False(t, got.Restricted, "an outsider rule restricts nothing for Podium people")

	outsider, err = s.UserPlaybookScope(ctx, "")
	require.NoError(t, err)
	require.False(t, outsider.MayUse("notes"), "refused, though open")
	require.True(t, outsider.MayUse("billing"), "allowed, though restricted")
	require.True(t, outsider.MayUse("triage"))
	require.True(t, outsider.MayUse("general"))
	require.Equal(t, map[string]string{"billing": bot.Login}, outsider.RunAs)

	// A person's scope is untouched by outsider rules.
	maya, err := s.UserPlaybookScope(ctx, "maya@acme.com")
	require.NoError(t, err)
	require.True(t, maya.MayUse("notes"))
	require.False(t, maya.MayUse("billing"))
	require.Empty(t, maya.RunAs)

	// Where no roles are enforced a restriction keeps a playbook from nobody, and the outsider
	// rules still hold.
	rules, err := s.OutsiderRulesScope(ctx)
	require.NoError(t, err)
	require.False(t, rules.All)
	require.True(t, rules.MayUse("billing"))
	require.Equal(t, bot.Login, rules.RunAs["billing"])
	require.True(t, rules.MayUse("not-in-any-rule"))
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "never", OutsidersRefuse, "")
	require.NoError(t, err)
	rules, err = s.OutsiderRulesScope(ctx)
	require.NoError(t, err)
	require.False(t, rules.MayUse("never"))

	// Changing who may run it keeps the outsider rule, and opening it does too.
	saved, err := s.SetPlaybookAccess(ctx, "rosa@acme.com", PlaybookAccess{Playbook: "billing", Restricted: false})
	require.NoError(t, err)
	require.Equal(t, OutsidersService, saved.Outsiders)
	require.Equal(t, bot.Login, saved.RunAs)
	saved, err = s.SetPlaybookAccess(ctx, "rosa@acme.com", PlaybookAccess{Playbook: "billing", Restricted: true})
	require.NoError(t, err)
	require.True(t, saved.Restricted)
	require.Equal(t, OutsidersService, saved.Outsiders)

	// It never runs as a person or as nobody in particular.
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "billing", OutsidersService, "maya@acme.com")
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "billing", OutsidersService, "")
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "billing", OutsidersService, "service:gone")
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "billing", OutsidersPodium, bot.Login)
	require.ErrorIs(t, err, ErrInvalidArgument)
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "billing", "everyone", "")
	require.ErrorIs(t, err, ErrInvalidArgument)

	// Its service account deleted, the rule refuses outsiders rather than running as Podium.
	require.NoError(t, s.DeleteServiceAccount(ctx, bot.Login))
	outsider, err = s.UserPlaybookScope(ctx, "")
	require.NoError(t, err)
	require.False(t, outsider.MayUse("billing"))
	require.Empty(t, outsider.RunAs)

	// Back to the default, an open playbook's row goes away.
	_, err = s.SetPlaybookOutsiders(ctx, "rosa@acme.com", "triage", OutsidersDefault, "")
	require.NoError(t, err)
	all, err := s.ListPlaybookAccess(ctx)
	require.NoError(t, err)
	for _, a := range all {
		require.NotEqual(t, "triage", a.Playbook)
	}
}
