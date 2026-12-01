package conductor

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLinkedSlackThreadsAreAPersonsOwnWordsToTheAssistant(t *testing.T) {
	var asked []string
	c := &Conductor{slackThreads: func(_ context.Context, login, sourceKey, text string) ([]BriefSlackThread, int) {
		asked = append(asked, login+"|"+sourceKey+"|"+text)
		return []BriefSlackThread{{URL: "1"}, {URL: "2"}, {URL: "3"}, {URL: "4"}}, 1
	}}
	ctx := context.Background()
	host := job{onHost: true}

	got, withheld := c.briefSlackThreads(ctx, host, "ada@acme.com",
		InboundEvent{SourceKey: "slack:C1:1.2", Text: "built around it", RecordText: "see https://acme.slack.com/archives/C2/p1"})
	assert.Len(t, got, MaxBriefSlackThreads, "at most three")
	assert.Equal(t, 2, withheld, "the ones left out, and the one past the limit")
	assert.Equal(t, []string{"ada@acme.com|slack:C1:1.2|see https://acme.slack.com/archives/C2/p1"}, asked,
		"the person's own words, not the instruction")

	asked = nil
	for name, call := range map[string]func() ([]BriefSlackThread, int){
		"a playbook's turn": func() ([]BriefSlackThread, int) {
			return c.briefSlackThreads(ctx, job{}, "ada@acme.com", InboundEvent{Text: "x"})
		},
		"nobody known": func() ([]BriefSlackThread, int) {
			return c.briefSlackThreads(ctx, host, "", InboundEvent{Text: "x"})
		},
		"a routine's run": func() ([]BriefSlackThread, int) {
			return c.briefSlackThreads(ctx, host, "ada@acme.com", InboundEvent{Text: "x", Routine: &RoutineRef{}})
		},
		"an automatic event": func() ([]BriefSlackThread, int) {
			return c.briefSlackThreads(ctx, host, "ada@acme.com", InboundEvent{Text: "x", Automatic: true})
		},
		"no briefer": func() ([]BriefSlackThread, int) {
			return (&Conductor{}).briefSlackThreads(ctx, host, "ada@acme.com", InboundEvent{Text: "x"})
		},
	} {
		got, withheld := call()
		assert.Nil(t, got, name)
		assert.Zero(t, withheld, name)
	}
	assert.Empty(t, asked)
}

func TestABriefWithoutSlackThreadsCarriesNoKey(t *testing.T) {
	b := &Brief{SessionID: "s", TurnID: "t", Source: BriefSource{Kind: SourceChat, Ref: "r"}}
	enc, err := b.encodeOnce()
	require.NoError(t, err)
	assert.NotContains(t, enc, "slack_threads")

	b.SlackThreads = []BriefSlackThread{{URL: "u", Channel: "incidents", Messages: []BriefSlackMessage{{Author: "a", At: "x", Text: "b"}}}}
	b.SlackThreadsWithheld = 1
	raw, err := json.Marshal(b)
	require.NoError(t, err)
	assert.Contains(t, string(raw),
		`"slack_threads":[{"url":"u","channel":"incidents","messages":[{"author":"a","at":"x","text":"b"}]}],"slack_threads_withheld":1`)
}
