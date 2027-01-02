package conductor

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// fakeScopes is podium-server's answer: ops is restricted, and only ada's roles include it.
type fakeScopes struct {
	mu    sync.Mutex
	asked []string
	err   error
}

func (f *fakeScopes) PlaybookScope(_ context.Context, login string) (*podiumv1.PlaybookScope, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, login)
	if f.err != nil {
		return nil, f.err
	}
	out := &podiumv1.PlaybookScope{Restricted: []string{"ops", "bugs"}}
	if login == "ada@acme.com" {
		out.Usable = []string{"ops"}
		out.Editable = []string{"ops"}
	}
	return out, nil
}

func (f *fakeScopes) calls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.asked)
}

func TestAScopeRunsOpenPlaybooksAndTheRestrictedOnesItsRolesName(t *testing.T) {
	s := scopeFromProto(&podiumv1.PlaybookScope{Restricted: []string{"ops", "bugs"}, Usable: []string{"ops"}})
	assert.True(t, s.MayUse("general"), "an open playbook is everybody's")
	assert.True(t, s.MayUse("ops"))
	assert.False(t, s.MayUse("bugs"))
	assert.True(t, s.MayEdit("general"))
	assert.False(t, s.MayEdit("ops"), "using a restricted playbook is not changing it")
	assert.True(t, EveryPlaybook.MayUse("bugs"))
}

func TestTheMenuLeavesOutWhatTheAskerMayNotRun(t *testing.T) {
	c := routingConductor(true)
	scopes := &fakeScopes{}
	c.SetPlaybookScopes(scopes)
	ctx := context.Background()

	names := func(ev InboundEvent) []string { return playbookNames(c.eventMenu(ctx, linearSource(), ev)) }
	ada := mentionPrompt("hello")
	assert.Contains(t, names(ada), "ops")
	assert.NotContains(t, names(ada), "bugs")

	bob := sessionPrompt("bob@acme.com", "u-2")
	assert.NotContains(t, names(bob), "ops")
	assert.Contains(t, names(bob), "general")

	// A delegated issue only bob's restricted playbook would claim is the assistant's to route.
	ev := delegationOf("OPS")
	ev.Login = "bob@acme.com"
	_, claimed := c.claimedPlaybook(ctx, linearSource(), c.profiles.Current(), &ev)
	assert.False(t, claimed)

	// The poller's ticket is the organization's own configuration, and is not asked about.
	assert.Contains(t, names(polledTicket()), "bugs")
}

func TestARestrictedPlaybookTurnIsRefusedWhereItWasAsked(t *testing.T) {
	c := routingConductor(true)
	c.SetPlaybookScopes(&fakeScopes{})
	src := linearSource()
	ctx := context.Background()

	assert.True(t, c.mayRunPlaybook(ctx, src, mentionPrompt("go"), "ops"))
	assert.Empty(t, src.reacted())

	assert.False(t, c.mayRunPlaybook(ctx, src, sessionPrompt("bob@acme.com", "u-2"), "ops"))
	assert.Equal(t, []Reaction{ReactionDeclined}, src.reacted(),
		"declined, not refused: a known person isn't told to sign in")

	outsider := sessionPrompt("", "u-9")
	assert.True(t, c.mayRunPlaybook(ctx, src, outsider, "general"), "somebody outside Podium still gets the open ones")
	assert.False(t, c.mayRunPlaybook(ctx, src, outsider, "ops"))
}

func TestARefusalSaysWhatTheAskerCanDo(t *testing.T) {
	assert.Equal(t, "You don't have access to the `ops` playbook. Ask an admin to add you to a role that includes it.",
		playbookRefusal("ops", false, "Fernhill AI", nil))

	// No account yet: most often a colleague who hasn't signed in, not a stranger.
	noAccount := playbookRefusal("ops", true, "Fernhill AI", nil)
	assert.Equal(t, "The `ops` playbook only runs for people who use Fernhill AI. "+
		"Sign in to Fernhill AI and ask me again, or ask a teammate to run it for you.", noAccount)
	assert.NotContains(t, noAccount, "role", "with no account they hold no roles and can't be given one")
	assert.NotContains(t, noAccount, "outside", "they belong to the organization; they just haven't signed in")

	assert.Equal(t, "I couldn't check your access to `ops` just now, so I didn't run it. Try again in a minute.",
		playbookRefusal("ops", true, "Fernhill AI", errors.New("connection refused")))
}

func TestTheScopeIsRememberedBrieflyAndStandsInWhenTheServerDoesNotAnswer(t *testing.T) {
	now := time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)
	c := identityConductor(&now)
	scopes := &fakeScopes{}
	c.SetPlaybookScopes(scopes)
	ctx := context.Background()

	_, err := c.PlaybookScope(ctx, "ada@acme.com")
	require.NoError(t, err)
	_, err = c.PlaybookScope(ctx, "ada@acme.com")
	require.NoError(t, err)
	assert.Equal(t, 1, scopes.calls(), "a fresh answer is reused")

	now = now.Add(scopeFresh + time.Second)
	scopes.err = errors.New("connection refused")
	got, err := c.PlaybookScope(ctx, "ada@acme.com")
	require.NoError(t, err, "a recent answer stands in for a blip")
	assert.True(t, got.MayUse("ops"))

	now = now.Add(scopeStale)
	_, err = c.PlaybookScope(ctx, "ada@acme.com")
	require.ErrorIs(t, err, ErrPlaybookScopeUnknown, "past that, nothing is guessed")

	_, err = c.PlaybookScope(ctx, "nobody-asked-before@acme.com")
	require.ErrorIs(t, err, ErrPlaybookScopeUnknown)
}

func TestWithoutScopesEveryPlaybookIsEverybodys(t *testing.T) {
	c := routingConductor(true)
	got, err := c.PlaybookScope(context.Background(), "bob@acme.com")
	require.NoError(t, err)
	assert.True(t, got.MayUse("ops"))
}

func TestDeniedIsWhatMayUseRefuses(t *testing.T) {
	scope := NewPlaybookScope([]string{"analyst", "payroll"}, []string{"analyst"}, nil)
	assert.Equal(t, []string{"payroll"}, scope.Denied())
	assert.Empty(t, EveryPlaybook.Denied())
}
