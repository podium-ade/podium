package conductor

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/store"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// outsiderScopes is podium-server's answer with outsider rules: somebody outside Podium may
// run the restricted ops playbook as service:ops-bot, and general as Podium.
type outsiderScopes struct{ err error }

func (o outsiderScopes) PlaybookScope(_ context.Context, login string) (*podiumv1.PlaybookScope, error) {
	if o.err != nil {
		return nil, o.err
	}
	out := &podiumv1.PlaybookScope{Restricted: []string{"ops", "bugs"}}
	if login == "" {
		out.Usable = []string{"ops"}
		out.RunAs = map[string]string{"ops": "service:ops-bot"}
	}
	return out, nil
}

func TestAnOutsidersPlaybookRunsAsTheServiceAccountItsRuleNames(t *testing.T) {
	c := routingConductor(true)
	c.SetPlaybookScopes(outsiderScopes{})
	ctx := context.Background()
	src := linearSource()
	sess := store.Session{ID: "sess-1"}

	outsider := sessionPrompt("", "u-9")
	require.True(t, c.mayRunPlaybook(ctx, src, outsider, "ops"), "the rule lets them run it, though restricted")
	require.True(t, c.runAsServiceAccount(ctx, src, sess, &outsider, "ops"))
	assert.Equal(t, "service:ops-bot", outsider.Login)
	who := c.requesterOf(ctx, outsider.Login, src, outsider)
	assert.Equal(t, "Ada", who.Name, "it is still for whoever asked")
	assert.Equal(t, SpeakerLinear+":org-1/u-9", who.Account)

	asPodium := sessionPrompt("", "u-9")
	require.True(t, c.runAsServiceAccount(ctx, src, sess, &asPodium, "general"))
	assert.Empty(t, asPodium.Login, "a playbook with no service account runs as Podium")

	person := sessionPrompt("bob@acme.com", "u-2")
	require.True(t, c.runAsServiceAccount(ctx, src, sess, &person, "ops"))
	assert.Equal(t, "bob@acme.com", person.Login, "a Podium person always acts as themselves")

	polled := polledTicket()
	require.True(t, c.runAsServiceAccount(ctx, src, sess, &polled, "ops"))
	assert.Empty(t, polled.Login, "what nobody asked for is the organization's, as Podium")

	assert.Empty(t, src.reacted())
}

func TestARunAsThatCannotBeReadDoesNotRunAsPodiumInstead(t *testing.T) {
	c := routingConductor(true)
	c.SetPlaybookScopes(outsiderScopes{err: errors.New("podium-server is away")})
	src := linearSource()
	outsider := sessionPrompt("", "u-9")
	assert.False(t, c.runAsServiceAccount(context.Background(), src, store.Session{}, &outsider, "ops"))
	assert.Empty(t, outsider.Login)
	assert.Equal(t, []Reaction{ReactionFailed}, src.reacted())
}

func TestADelegationIsAnOutsidersWhenASurfaceAccountAndNoLoginAskedForIt(t *testing.T) {
	c := routingConductor(true)
	outsider := turnGrant{turnID: "t1", requester: requester{Name: "Dana", Via: "Slack", Account: "slack:U1"}}
	assert.True(t, c.outsiderGrant(outsider, ""))
	assert.False(t, c.outsiderGrant(outsider, "dana@acme.com"), "a Podium person")
	assert.False(t, c.outsiderGrant(turnGrant{turnID: "t2"}, ""), "nobody asked: an automatic review")
}

func TestAServiceAccountIsNeverWhoRequestedTheWork(t *testing.T) {
	c := routingConductor(true)
	name, who := c.requestedBy(context.Background(), "service:ops-bot")
	assert.Empty(t, name)
	assert.Empty(t, who)
}
