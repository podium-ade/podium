package api

import (
	"context"
	"errors"
	"testing"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// oneServiceAccount knows service:ops-bot, owned by maya.
type oneServiceAccount struct{ down bool }

func (o oneServiceAccount) ServiceAccount(_ context.Context, login string) (*podiumv1.ServiceAccount, error) {
	if o.down {
		return nil, connect.NewError(connect.CodeUnavailable, errors.New("podium-server is away"))
	}
	if login != "service:ops-bot" {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("no such service account"))
	}
	return &podiumv1.ServiceAccount{Login: login, Name: "ops-bot", Owner: "maya@acme.com"}, nil
}

func TestAServiceAccountsConnectionsAreItsManagers(t *testing.T) {
	s := &AgentService{}
	s.SetServiceAccounts(oneServiceAccount{})
	admin := context.WithValue(loginCtx("rosa@acme.com"), infraKey{}, true)

	for name, ctx := range map[string]context.Context{"its owner": loginCtx("maya@acme.com"), "an admin": admin} {
		got, err := s.connectionOwner(ctx, "service:ops-bot", "personal")
		require.NoError(t, err, name)
		assert.Equal(t, "service:ops-bot", got, name)
		got, err = s.mcpOwner(ctx, false, "service:ops-bot")
		require.NoError(t, err, name)
		assert.Equal(t, "service:ops-bot", got, name)
		got, err = s.githubOwner(ctx, "service:ops-bot")
		require.NoError(t, err, name)
		assert.Equal(t, "service:ops-bot", got, name)
	}

	got, err := s.connectionOwner(loginCtx("bob@acme.com"), "", "bob@acme.com")
	require.NoError(t, err)
	assert.Equal(t, "bob@acme.com", got, "no for_login is the caller's own")

	_, err = s.connectionOwner(loginCtx("bob@acme.com"), "service:ops-bot", "bob@acme.com")
	assert.Equal(t, connect.CodePermissionDenied, connect.CodeOf(err), "a member who does not own it")
	_, err = s.connectionOwner(admin, "maya@acme.com", "")
	assert.Equal(t, connect.CodePermissionDenied, connect.CodeOf(err), "not even an admin reaches a person's own")
	_, err = s.connectionOwner(admin, "service:gone", "")
	assert.Equal(t, connect.CodeNotFound, connect.CodeOf(err))
	_, err = s.mcpOwner(admin, true, "service:ops-bot")
	assert.Equal(t, connect.CodeInvalidArgument, connect.CodeOf(err), "global and a service account's at once")

	s.SetServiceAccounts(oneServiceAccount{down: true})
	_, err = s.connectionOwner(admin, "service:ops-bot", "")
	assert.Equal(t, connect.CodeUnavailable, connect.CodeOf(err), "unknown is refused, not guessed")

	s.SetServiceAccounts(nil)
	_, err = s.connectionOwner(admin, "service:ops-bot", "")
	assert.Equal(t, connect.CodeFailedPrecondition, connect.CodeOf(err))
}
