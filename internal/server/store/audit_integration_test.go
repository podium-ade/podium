//go:build integration

package store

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

// The audit screen pages back through the log, narrowed to kinds of action, one actor or one
// subject.
func TestListAuditPageFiltersAndPages(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	for _, e := range []struct{ actor, action, subject string }{
		{"rosa@acme.com", ActionRoleCreate, "role_ops"},
		{"rosa@acme.com", ActionUserCustomRolesSet, "maya@acme.com"},
		{"lena@acme.com", ActionServiceAccountCreate, "service:ops-bot"},
		{"lena@acme.com", ActionSecretSet, "LINEAR_KEY"},
		{"lena@acme.com", ActionSecretResolve, "LINEAR_KEY"},
		{"rosa@acme.com", ActionRoleUpdate, "role_ops"},
	} {
		require.NoError(t, s.Audit(ctx, e.actor, e.action, e.subject, nil))
	}

	all, more, err := s.ListAuditPage(ctx, AuditQuery{})
	require.NoError(t, err)
	require.False(t, more)
	require.Len(t, all, 6)
	require.Equal(t, ActionRoleUpdate, all[0].Action, "newest first")

	roles, _, err := s.ListAuditPage(ctx, AuditQuery{Prefixes: []string{"role.", "user."}})
	require.NoError(t, err)
	require.Len(t, roles, 3)

	// A prefix is a prefix, not a pattern: secret.set doesn't match secret.resolve.
	sets, _, err := s.ListAuditPage(ctx, AuditQuery{Prefixes: []string{"secret.set"}})
	require.NoError(t, err)
	require.Len(t, sets, 1)

	lena, _, err := s.ListAuditPage(ctx, AuditQuery{Actor: "lena@acme.com"})
	require.NoError(t, err)
	require.Len(t, lena, 3)

	ops, _, err := s.ListAuditPage(ctx, AuditQuery{Subject: "role_ops"})
	require.NoError(t, err)
	require.Len(t, ops, 2)

	first, more, err := s.ListAuditPage(ctx, AuditQuery{Limit: 4})
	require.NoError(t, err)
	require.True(t, more)
	require.Len(t, first, 4)
	rest, more, err := s.ListAuditPage(ctx, AuditQuery{Limit: 4, BeforeID: first[3].ID})
	require.NoError(t, err)
	require.False(t, more)
	require.Len(t, rest, 2)
	require.Equal(t, ActionRoleCreate, rest[1].Action)
}
