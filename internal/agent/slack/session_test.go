package slack

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/slack-go/slack/slackevents"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/conductor"
)

// sessionStatuses is every status this source told Slack, in order.
func sessionStatuses(t *testing.T, f *fakeSlack) []string {
	t.Helper()
	var out []string
	for _, m := range f.methods() {
		if m == "agents.sessions.setStatus" {
			out = append(out, f.form(t, m, len(out)).Get("status"))
		}
	}
	return out
}

// A turn's session is processing while it works — which is what puts Slack's Stop beside the
// thread — and active once it is over. Slack moves it on by itself for neither.
func TestATurnsSessionIsProcessingUntilItEnds(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.2"}`)
	s := testSource(t, f)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	activity(t, s, stepsRef, toolDoc("read", "filePath", "app.go"))
	_, err := s.Post(t.Context(), stepsRef, conductor.Outbound{Type: conductor.OutFinal, Text: "done"})
	require.NoError(t, err)
	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionDone))

	assert.Equal(t, []string{"processing", "active"}, sessionStatuses(t, f),
		"a step while processing says nothing new")
	form := f.form(t, "agents.sessions.setStatus", 0)
	assert.Equal(t, "C1", form.Get("channel_id"))
	assert.Equal(t, "100.1", form.Get("thread_ts"), "the thread, not the trigger")
	assert.NotContains(t, f.methods(), "assistant.threads.setStatus", "no legacy status beside a session")
}

// A question suspends the session — the turn waits on the person — and the next step after
// the answer puts it back to processing.
func TestAQuestionSuspendsTheSessionAndTheNextStepResumesIt(t *testing.T) {
	f := newFakeSlack(t)
	for _, ts := range []string{"200.1", "200.2", "200.3"} {
		f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"`+ts+`"}`)
	}
	s := testSource(t, f)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	_, err := s.Post(t.Context(), stepsRef, conductor.Outbound{Type: conductor.OutQuestion, Text: "Which one?"})
	require.NoError(t, err)
	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionAwaiting))
	activity(t, s, stepsRef, toolDoc("edit", "filePath", "app.go"))

	assert.Equal(t, []string{"processing", "suspended", "processing"}, sessionStatuses(t, f))
}

// A session nobody started is not ended or suspended: a refused mention, or a question from a
// turn on a workspace that just turned sessions on, creates nothing.
func TestNoSessionIsCreatedExceptByWork(t *testing.T) {
	f := newFakeSlack(t)
	s := testSource(t, f)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionAwaiting))
	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionDone))
	assert.Empty(t, sessionStatuses(t, f))
}

// A long turn says processing again before Slack lets the session lapse after an hour.
func TestALongTurnRefreshesItsSession(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	s := testSource(t, f)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	s.stepsMu.Lock()
	s.sessions["C1/100.1"] = threadSession{status: sessionProcessing, at: time.Now().Add(-sessionRefresh)}
	s.stepsMu.Unlock()
	activity(t, s, stepsRef, toolDoc("read", "filePath", "app.go"))

	assert.Equal(t, []string{"processing", "processing"}, sessionStatuses(t, f))
}

// The event is one slack-go does not know; registering it is what lets it through Socket
// Mode's parser at all.
func TestTheStopEventParses(t *testing.T) {
	raw := `{"type":"event_callback","team_id":"T1","event":{"type":"agent_session_stopped",` +
		`"channel":"C1","thread_ts":"100.1","user":"U1","event_ts":"1.2","streaming_message_ts":[]}}`
	ev, err := slackevents.ParseEvent(json.RawMessage(raw), slackevents.OptionNoVerifyToken())
	require.NoError(t, err)
	stop, ok := ev.InnerEvent.Data.(*AgentSessionStoppedEvent)
	require.True(t, ok, "%T", ev.InnerEvent.Data)
	assert.Equal(t, "C1", stop.Channel)
	assert.Equal(t, "100.1", stop.ThreadTS)
	assert.Equal(t, "U1", stop.User)
}

type stopCall struct{ key, speaker, email, author, avatar string }

type stopRecorder struct {
	mu    sync.Mutex
	calls []stopCall
	err   error
}

func (r *stopRecorder) stop(_ context.Context, key, speaker, email, author, avatar string) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, stopCall{key, speaker, email, author, avatar})
	return r.err == nil, r.err
}

const aliceInfo = `{"ok":true,"user":{"id":"U1","team_id":"T1","name":"alice","is_email_confirmed":true,` +
	`"profile":{"display_name":"Alice","email":"alice@acme.com","image_72":"https://avatars.example/alice.png"}}}`

// Stop from a Podium member stops the thread's conversation by its source key, and ends the
// session's processing so the button goes.
func TestStopStopsTheThreadsWork(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.info", aliceInfo)
	s := testSource(t, f)
	s.botTeamID = "T1"
	rec := &stopRecorder{}
	s.SetStopper(rec.stop)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	s.sessionStopped(t.Context(), &AgentSessionStoppedEvent{Channel: "C1", ThreadTS: "100.1", User: "U1"})

	require.Len(t, rec.calls, 1)
	assert.Equal(t, "slack:C1:100.1", rec.calls[0].key)
	assert.Equal(t, stopCall{"slack:C1:100.1", "T1/U1", "alice@acme.com", "Alice", "https://avatars.example/alice.png"}, rec.calls[0],
		"the Stopper is told who pressed it, and their name and picture, so recording the account does not blank them")
	assert.Equal(t, []string{"processing", "active"}, sessionStatuses(t, f))

	// The cancelled turn's own end then has nothing left to say.
	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionFailed))
	assert.Equal(t, []string{"processing", "active"}, sessionStatuses(t, f))
}

// A thread bound to a pull request is that PR's conversation, so its Stop stops the PR's work.
func TestStopInAReviewThreadStopsThePullRequest(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.info", aliceInfo)
	s := testSource(t, f)
	s.botTeamID = "T1"
	rec := &stopRecorder{}
	s.SetStopper(rec.stop)
	s.SetReview(&fakeReview{bound: map[string]string{"C1/100.1": "github:acme/app#7"}})

	s.sessionStopped(t.Context(), &AgentSessionStoppedEvent{Channel: "C1", ThreadTS: "100.1", User: "U1"})

	require.Len(t, rec.calls, 1)
	assert.Equal(t, "github:acme/app#7", rec.calls[0].key)
}

// Somebody who is not a Podium member cannot stop the work, and the session stays processing
// because the work goes on.
func TestStopFromANonMemberIsIgnored(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.info", `{"ok":true,"user":{"id":"U9","team_id":"T9","name":"mallory","profile":{"email":"m@evil.example"}}}`)
	s := testSource(t, f)
	s.botTeamID = "T1"
	rec := &stopRecorder{}
	s.SetStopper(rec.stop)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	s.sessionStopped(t.Context(), &AgentSessionStoppedEvent{Channel: "C1", ThreadTS: "100.1", User: "U9"})

	assert.Empty(t, rec.calls)
	assert.Equal(t, []string{"processing"}, sessionStatuses(t, f))
}

// Somebody Slack vouches for but who is not a Podium login: the Stopper refuses, and the
// session stays processing.
func TestStopFromSomebodyNotInPodiumLeavesTheSessionProcessing(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.info", aliceInfo)
	s := testSource(t, f)
	s.botTeamID = "T1"
	rec := &stopRecorder{err: ErrNotMember}
	s.SetStopper(rec.stop)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	s.sessionStopped(t.Context(), &AgentSessionStoppedEvent{Channel: "C1", ThreadTS: "100.1", User: "U1"})

	require.Len(t, rec.calls, 1)
	assert.Equal(t, []string{"processing"}, sessionStatuses(t, f))
}

// A Stop the conductor could not carry out leaves the session processing: the work goes on.
func TestAFailedStopLeavesTheSessionProcessing(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.info", aliceInfo)
	s := testSource(t, f)
	s.botTeamID = "T1"
	rec := &stopRecorder{err: errors.New("the conductor is not running")}
	s.SetStopper(rec.stop)

	require.NoError(t, s.React(t.Context(), stepsRef, conductor.ReactionWorking))
	s.sessionStopped(t.Context(), &AgentSessionStoppedEvent{Channel: "C1", ThreadTS: "100.1", User: "U1"})

	assert.Equal(t, []string{"processing"}, sessionStatuses(t, f))
}
