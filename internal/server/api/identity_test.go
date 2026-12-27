package api

import (
	"context"
	"testing"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/require"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/transport"
)

func TestWhoAmI(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		id   transport.Identity
		want *podiumv1.WhoAmIResponse
	}{
		{
			name: "a tailnet user",
			id: transport.Identity{
				Kind:        transport.KindUser,
				Login:       "user@example.com",
				DisplayName: "Example User",
			},
			want: &podiumv1.WhoAmIResponse{
				Login:       "user@example.com",
				DisplayName: "Example User",
				Kind:        podiumv1.IdentityKind_IDENTITY_KIND_USER,
			},
		},
		{
			name: "a node, with its tags",
			id: transport.Identity{
				Kind:     transport.KindNode,
				Login:    "podiumbot1.tail0a1b2c.ts.net",
				NodeTags: []string{"tag:podium-node"},
			},
			want: &podiumv1.WhoAmIResponse{
				Login: "podiumbot1.tail0a1b2c.ts.net",
				Kind:  podiumv1.IdentityKind_IDENTITY_KIND_NODE,
				Tags:  []string{"tag:podium-node"},
			},
		},
		{
			name: "the local transport's shared token",
			id:   transport.Identity{Kind: transport.KindLocalToken, Login: "local"},
			want: &podiumv1.WhoAmIResponse{
				Login: "local",
				Kind:  podiumv1.IdentityKind_IDENTITY_KIND_LOCAL_TOKEN,
			},
		},
		{
			name: "the conductor",
			id:   transport.Identity{Kind: transport.KindAgent, Login: "agent"},
			want: &podiumv1.WhoAmIResponse{
				Login: "agent",
				Kind:  podiumv1.IdentityKind_IDENTITY_KIND_AGENT,
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := transport.NewContext(t.Context(), tc.id)
			res, err := NewIdentityService(nil, false, false).WhoAmI(ctx, connect.NewRequest(&podiumv1.WhoAmIRequest{}))
			require.NoError(t, err)
			require.Equal(t, tc.want.GetLogin(), res.Msg.GetLogin())
			require.Equal(t, tc.want.GetDisplayName(), res.Msg.GetDisplayName())
			require.Equal(t, tc.want.GetKind(), res.Msg.GetKind())
			require.Equal(t, tc.want.GetTags(), res.Msg.GetTags())
		})
	}
}

func TestWhoAmIWithoutTheMiddlewareIsUnauthenticated(t *testing.T) {
	t.Parallel()
	_, err := NewIdentityService(nil, false, false).WhoAmI(context.Background(), connect.NewRequest(&podiumv1.WhoAmIRequest{}))
	require.Equal(t, connect.CodeUnauthenticated, connect.CodeOf(err))
}

// A Tailscale login claims an instance as a Google session does: no Google sign-in needed.
// Without a store the claim gets as far as the store, which is past every precondition.
func TestClaimDoesNotRequireGoogle(t *testing.T) {
	t.Parallel()
	ctx := transport.NewContext(t.Context(), transport.Identity{
		Kind:  transport.KindUser,
		Login: "alice@github",
	})
	_, err := NewIdentityService(nil, false, false).Claim(ctx, connect.NewRequest(&podiumv1.ClaimRequest{
		HostedDomain: "github",
	}))
	require.Equal(t, connect.CodeInternal, connect.CodeOf(err))
	require.ErrorContains(t, err, "store is not configured")
}

func TestClaimRejectsLocalToken(t *testing.T) {
	t.Parallel()
	ctx := transport.NewContext(t.Context(), transport.Identity{
		Kind:  transport.KindLocalToken,
		Login: "local",
	})
	_, err := NewIdentityService(nil, false, true).Claim(ctx, connect.NewRequest(&podiumv1.ClaimRequest{
		HostedDomain: "acme.com",
	}))
	require.Equal(t, connect.CodeFailedPrecondition, connect.CodeOf(err))
}

func TestWhoAmIReportsGoogleEnabled(t *testing.T) {
	t.Parallel()
	ctx := transport.NewContext(t.Context(), transport.Identity{
		Kind:  transport.KindUser,
		Login: "alice@acme.com",
	})
	res, err := NewIdentityService(nil, false, true).WhoAmI(ctx, connect.NewRequest(&podiumv1.WhoAmIRequest{}))
	require.NoError(t, err)
	require.True(t, res.Msg.GetGoogleAuthEnabled())
	require.False(t, res.Msg.GetCanClaim(), "without a store there is no claim_domain to offer")
}
