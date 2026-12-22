package api

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

func TestTheConductorStoresAPersonalMCPCredentialForThatPerson(t *testing.T) {
	s := NewSecretService(nil, nil, nil)
	agent := transport.NewContext(context.Background(), transport.Identity{Kind: transport.KindAgent, Login: "agent"})

	scope, owner, err := s.authorizeWrite(agent, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "mcp.linear_token", "ada@acme.com")
	require.NoError(t, err)
	assert.Equal(t, store.SecretScopePersonal, scope)
	assert.Equal(t, "ada@acme.com", owner)

	_, _, err = s.authorizeWrite(agent, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "ADA_NOTE", "ada@acme.com")
	require.Error(t, err)
	_, _, err = s.authorizeWrite(agent, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "mcp.linear_token", "")
	require.Error(t, err)
	_, _, err = s.authorizeWrite(agent, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "podium.agent.mcp.linear_token", "ada@acme.com")
	require.Error(t, err)

	// A person's own model credential and its refresh token, likewise.
	for _, name := range []string{"model.anthropic.api_key", "model.openai.refresh_token"} {
		scope, owner, err = s.authorizeWrite(agent, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, name, "ada@acme.com")
		require.NoError(t, err, name)
		assert.Equal(t, store.SecretScopePersonal, scope)
		assert.Equal(t, "ada@acme.com", owner)
	}

	dev := transport.NewContext(context.Background(), transport.Identity{Kind: transport.KindLocalToken, Login: "local"})
	_, _, err = s.authorizeWrite(dev, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "mcp.linear_token", "ada@acme.com")
	require.Error(t, err)

	person := transport.NewContext(context.Background(), transport.Identity{Kind: transport.KindUser, Login: "ada@acme.com"})
	scope, owner, err = s.authorizeWrite(person, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "ADA_NOTE", "")
	require.NoError(t, err)
	assert.Equal(t, store.SecretScopePersonal, scope)
	assert.Equal(t, "ada@acme.com", owner)
	_, _, err = s.authorizeWrite(person, podiumv1.SecretScope_SECRET_SCOPE_PERSONAL, "ADA_NOTE", "bob@acme.com")
	require.Error(t, err)

	listed, mcpOnly, err := s.listOwner(agent, "ada@acme.com")
	require.NoError(t, err)
	assert.Equal(t, "ada@acme.com", listed)
	assert.True(t, mcpOnly)
	listed, mcpOnly, err = s.listOwner(agent, "")
	require.NoError(t, err)
	assert.Empty(t, listed)
	assert.False(t, mcpOnly)
	_, _, err = s.listOwner(dev, "ada@acme.com")
	require.Error(t, err)
	_, _, err = s.listOwner(person, "bob@acme.com")
	require.Error(t, err)
}

// serviceUsers is a userLookup with one service account, owned by maya, and one admin, rosa.
type serviceUsers struct{}

func (serviceUsers) UserAccess(_ context.Context, login string) (store.Access, error) {
	if login == "rosa@acme.com" {
		return store.Access{Builtin: store.RoleAdmin}, nil
	}
	return store.Access{Builtin: store.RoleMember}, nil
}

func (serviceUsers) GetServiceAccount(_ context.Context, login string) (store.ServiceAccount, error) {
	if login == "service:ops-bot" {
		return store.ServiceAccount{Login: login, Name: "ops-bot", Owner: "maya@acme.com"}, nil
	}
	return store.ServiceAccount{}, store.ErrNotFound
}

func TestAServiceAccountsSecretsAreItsManagers(t *testing.T) {
	s := NewSecretService(nil, serviceUsers{}, nil)
	as := func(kind transport.IdentityKind, login string) context.Context {
		return transport.NewContext(context.Background(), transport.Identity{Kind: kind, Login: login})
	}
	personal := podiumv1.SecretScope_SECRET_SCOPE_PERSONAL

	for _, who := range []context.Context{
		as(transport.KindUser, "maya@acme.com"), // its owner
		as(transport.KindUser, "rosa@acme.com"), // an admin
		as(transport.KindLocalToken, "local"),   // the dev token
	} {
		scope, owner, err := s.authorizeWrite(who, personal, "LINEAR_API_KEY", "service:ops-bot")
		require.NoError(t, err)
		assert.Equal(t, store.SecretScopePersonal, scope)
		assert.Equal(t, "service:ops-bot", owner)
		listed, mcpOnly, err := s.listOwner(who, "service:ops-bot")
		require.NoError(t, err)
		assert.Equal(t, "service:ops-bot", listed)
		assert.False(t, mcpOnly)
	}

	bob := as(transport.KindUser, "bob@acme.com")
	_, _, err := s.authorizeWrite(bob, personal, "LINEAR_API_KEY", "service:ops-bot")
	require.Error(t, err, "a member who does not own it")
	_, _, err = s.listOwner(bob, "service:ops-bot")
	require.Error(t, err)
	_, _, err = s.authorizeWrite(as(transport.KindUser, "rosa@acme.com"), personal, "LINEAR_API_KEY", "maya@acme.com")
	require.Error(t, err, "an admin still cannot write a person's own secrets")
	_, _, err = s.authorizeWrite(as(transport.KindUser, "rosa@acme.com"), personal, "LINEAR_API_KEY", "service:gone")
	require.Error(t, err, "nor one of a service account that does not exist")
	_, _, err = s.authorizeWrite(as(transport.KindLocalToken, "local"), personal, "LINEAR_API_KEY", "maya@acme.com")
	require.Error(t, err)
}
