//go:build integration

package conductor_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/conductor/fakesource"
	"github.com/podium-ade/podium/internal/agent/store"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// Who may start a turn (identity.go): only somebody who resolved to a Podium login, on Slack
// and on GitHub. A GitHub command (`/review`) is a routine's, with its own conditions on who may
// ask, and never reaches this gate (ghreview's routine events).

// strangerSlack is a Slack mention from a workspace member whose email is not a login that
// ever signed in to Podium.
func strangerSlack(ref, text string) conductor.InboundEvent {
	ev := threadInbound(ref, text)
	ev.Author = "Mallory"
	ev.Login = "mallory@acme.com"
	ev.SpeakerID = "T1/U666"
	return ev
}

// strangerGitHub is a comment from a GitHub account nobody connected to Podium.
func strangerGitHub(text string) conductor.InboundEvent {
	ev := githubInbound(text)
	ev.Author = "mallory"
	ev.SpeakerID = "666"
	return ev
}

// A Slack mention from somebody who is not in Podium is heard — the mirror has it — and
// refused: 🚫, no task, and the thread stays invisible to everybody signed in.
func TestASlackMentionFromOutsidePodiumIsRefusedButRecorded(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceSlack)
	src.Mirrors()
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ctx := context.Background()
	ev := strangerSlack("C1/50.1", "deploy prod")
	require.NoError(t, src.Send(ctx, ev))
	waitFor(t, 30*time.Second, "the refusal", func() bool {
		return contains(reactions(src.Records()), string(conductor.ReactionRefused))
	})
	assert.Empty(t, fake.Specs(), "nothing runs")
	assert.NotContains(t, reactions(src.Records()), string(conductor.ReactionWorking))

	chat, err := st.ChatBySourceKey(ctx, ev.SourceKey)
	require.NoError(t, err, "the message is still recorded")
	assert.Empty(t, chat.Login, "nobody in Podium spoke, so nobody owns it")
	msgs, err := st.ListChatMessages(ctx, chat.ID, 0)
	require.NoError(t, err)
	require.Len(t, msgs, 1)
	assert.Equal(t, "Mallory", msgs[0].Author)

	listed, _, err := st.ListChats(ctx, testSpeaker, false, 0, "")
	require.NoError(t, err)
	assert.NotContains(t, chatIDsOf(listed), chat.ID)
	_, err = st.IdentityLogin(ctx, store.ProviderSlack, "T1/U666")
	require.ErrorIs(t, err, store.ErrNotFound, "a stranger is never recorded as anybody")
}

// A Slack mention from a Podium person runs, makes them a participant and the owner, records
// their Slack account, and puts the thread — and its session — in their lists.
func TestASlackMentionFromAPodiumPersonMakesThemAParticipant(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceSlack)
	src.Mirrors()
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ctx := context.Background()
	ev := threadInbound("C1/51.1", "what is the plan?")
	require.NoError(t, src.Send(ctx, ev))
	waitFor(t, 30*time.Second, "a task to be created", func() bool { return len(fake.Specs()) == 1 })

	chat, err := st.ChatBySourceKey(ctx, ev.SourceKey)
	require.NoError(t, err)
	assert.Equal(t, testSpeaker, chat.Login, "the first Podium participant owns a mirrored chat")
	listed, _, err := st.ListChats(ctx, testSpeaker, false, 0, "")
	require.NoError(t, err)
	assert.Contains(t, chatIDsOf(listed), chat.ID)
	sessions, _, err := st.ListSessions(ctx, testSpeaker, false, 0, "")
	require.NoError(t, err)
	var keys []string
	for _, s := range sessions {
		keys = append(keys, s.SourceKey)
	}
	assert.Contains(t, keys, ev.SourceKey, "the Sessions tab shows the Slack thread too")

	login, err := st.IdentityLogin(ctx, store.ProviderSlack, testSlackAccount)
	require.NoError(t, err)
	assert.Equal(t, testSpeaker, login)

	// Somebody else in Podium has not taken part, and does not see it.
	other, _, err := st.ListChats(ctx, "bob@acme.com", false, 0, "")
	require.NoError(t, err)
	assert.NotContains(t, chatIDsOf(other), chat.ID)
}

// An email on a domain the instance does not allow is not resolved, even for a login that
// has signed in.
func TestASlackSpeakerOnAnotherDomainIsNotResolved(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceSlack)
	t.Cleanup(src.Close)
	startWith(t, st, fake, src, func(o *conductor.Options) { o.AllowedDomains = []string{"other.com"} })

	require.NoError(t, src.Send(context.Background(), threadInbound("C1/52.1", "hi")))
	waitFor(t, 30*time.Second, "the refusal", func() bool {
		return contains(reactions(src.Records()), string(conductor.ReactionRefused))
	})
	assert.Empty(t, fake.Specs())
}

// On GitHub, an unlinked commenter is refused with a reaction; a reply nobody addressed to the
// App is refused silently.
func TestAnUnlinkedGitHubRequestIsRefused(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceGitHub)
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ctx := context.Background()
	require.NoError(t, src.Send(ctx, strangerGitHub("please fix the tests")))
	waitFor(t, 30*time.Second, "the refusal", func() bool {
		return contains(reactions(src.Records()), string(conductor.ReactionRefused))
	})
	quiet := strangerGitHub("and this?")
	quiet.Mentioned = false
	quiet.Ref = "acme/repo/12/42/pull_request/1"
	require.NoError(t, src.Send(ctx, quiet))
	time.Sleep(500 * time.Millisecond)
	refused := 0
	for _, r := range reactions(src.Records()) {
		if r == string(conductor.ReactionRefused) {
			refused++
		}
	}
	assert.Equal(t, 1, refused, "an unaddressed reply gets no reaction")
	assert.Empty(t, fake.Specs())
}

// A linked GitHub commenter passes the gate with their whole comment. With no host runtime
// a pull request runs its review playbook, which this profile lacks, so being admitted shows
// as that failure rather than as a refusal.
func TestALinkedGitHubCommenterIsAdmitted(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceGitHub)
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	require.NoError(t, src.Send(context.Background(), githubInbound("why is this a race?")))
	waitFor(t, 30*time.Second, "the comment to be admitted", func() bool {
		return len(posts(src.Records(), conductor.OutFailure)) > 0
	})
	assert.NotContains(t, reactions(src.Records()), string(conductor.ReactionRefused))
}

// Disconnecting GitHub takes effect at once, on every conductor: the account's next comment is
// a stranger's, not the person it used to belong to. Nothing remembers the old answer.
func TestADisconnectedGitHubAccountIsAStrangerAtOnce(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceGitHub)
	t.Cleanup(src.Close)
	start(t, st, fake, src)
	ctx := context.Background()

	require.NoError(t, src.Send(ctx, githubInbound("why is this a race?")))
	waitFor(t, 30*time.Second, "the comment to be admitted", func() bool {
		return len(posts(src.Records(), conductor.OutFailure)) > 0
	})
	require.NotContains(t, reactions(src.Records()), string(conductor.ReactionRefused))

	require.NoError(t, st.DeleteIdentitiesOf(ctx, store.ProviderGitHub, testSpeaker))
	again := githubInbound("and now fix it")
	again.Ref = "acme/repo/12/42/pull_request/9"
	require.NoError(t, src.Send(ctx, again))
	waitFor(t, 10*time.Second, "the disconnected account to be refused", func() bool {
		return contains(reactions(src.Records()), string(conductor.ReactionRefused))
	})
}

// Slack lowercases a workspace email; podium-server may spell the same person's login with
// capitals. The Slack speaker still resolves, to the login as podium-server spells it, which is
// what owns the chat and what every other comparison uses.
func TestASlackSpeakerResolvesToTheLoginAsPodiumSpellsIt(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceSlack)
	src.Mirrors()
	t.Cleanup(src.Close)
	start(t, st, fake, src)
	ctx := context.Background()
	require.NoError(t, st.UpsertIdentity(ctx, store.Identity{
		Login: "Dana@acme.com", Provider: store.ProviderWeb, ExternalID: "Dana@acme.com",
	}))

	ev := threadInbound("C1/61.1", "what is the plan?")
	ev.Login = "dana@acme.com"
	ev.SpeakerID = "T1/U_DANA"
	require.NoError(t, src.Send(ctx, ev))
	waitFor(t, 30*time.Second, "a task to be created", func() bool { return len(fake.Specs()) == 1 })
	chat, err := st.ChatBySourceKey(ctx, ev.SourceKey)
	require.NoError(t, err)
	assert.Equal(t, "Dana@acme.com", chat.Login)
}

// linearPrompt is a prompt in a Linear agent session, as the app hands it over: the email of
// whoever wrote it, as a candidate, and their account in the workspace.
func linearPrompt(session, text, email, user string) conductor.InboundEvent {
	ev := inbound("issue-1/team-1/ENG-1/"+session, text)
	ev.SourceKind = conductor.SourceLinear
	ev.SourceKey = "linear:session:" + session
	ev.BriefKind = conductor.SourceLinear
	ev.Channel = ""
	ev.Env = nil
	ev.Mentioned = true
	ev.Author = email
	ev.Login = email
	ev.SpeakerProvider = conductor.SpeakerLinear
	ev.SpeakerID = store.LinearExternalID("org-1", user)
	return ev
}

// A Linear agent session is answered only for somebody in Podium. Anybody else is told in the
// session (the source turns ReactionRefused into an error) and nothing runs or is recorded.
func TestALinearPromptFromOutsidePodiumIsRefused(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceLinear)
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ctx := context.Background()
	require.NoError(t, src.Send(ctx, linearPrompt("s-1", "deploy prod", "mallory@acme.com", "u-666")))
	waitFor(t, 30*time.Second, "the refusal", func() bool {
		return contains(reactions(src.Records()), string(conductor.ReactionRefused))
	})
	assert.Empty(t, fake.Specs(), "nothing runs")
	assert.NotContains(t, reactions(src.Records()), string(conductor.ReactionWorking),
		"so a delegated issue is never moved")
	_, err := st.IdentityLogin(ctx, store.ProviderLinear, "org-1/u-666")
	require.ErrorIs(t, err, store.ErrNotFound, "a stranger is never recorded as anybody")
}

// A Podium person's prompt runs, as them, and their Linear account is recorded as theirs.
func TestALinearPromptFromAPodiumPersonRunsAsThem(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceLinear)
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ctx := context.Background()
	ev := linearPrompt("s-2", "fix the build", testSpeaker, "u-1")
	require.NoError(t, src.Send(ctx, ev))
	waitFor(t, 30*time.Second, "a task to be created", func() bool { return len(fake.Specs()) == 1 })
	waitFor(t, 30*time.Second, "the turn to be recorded", func() bool { return len(startedBy(t, st, ev.SourceKey)) == 1 })
	assert.Equal(t, []string{testSpeaker}, startedBy(t, st, ev.SourceKey))

	login, err := st.IdentityLogin(ctx, store.ProviderLinear, "org-1/u-1")
	require.NoError(t, err)
	assert.Equal(t, testSpeaker, login)
}

// The poller is the unauthenticated mode, and is unchanged: a polled ticket names nobody and
// still runs, as nobody.
func TestAPolledLinearTicketStillRunsAsNobody(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceLinear)
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ev := inbound("issue-2/team-1/ENG-2", "ENG-2 — fix the build")
	ev.SourceKind = conductor.SourceLinear
	ev.SourceKey = "linear:issue-2"
	ev.BriefKind = conductor.SourceLinear
	ev.Playbook = "coder"
	ev.Channel = ""
	ev.Env = nil
	require.NoError(t, src.Send(context.Background(), ev))
	waitFor(t, 30*time.Second, "a task to be created", func() bool { return len(fake.Specs()) == 1 })
	waitFor(t, 30*time.Second, "the turn to be recorded", func() bool { return len(startedBy(t, st, ev.SourceKey)) == 1 })
	assert.Equal(t, []string{""}, startedBy(t, st, ev.SourceKey))
	assert.NotContains(t, reactions(src.Records()), string(conductor.ReactionRefused))
}

// While alice's Linear turn is up, bob replies in the same session. His words do not go into
// her task, which runs with her credentials: they wait and become a turn of his own.
func TestASecondLinearPersonsReplyIsATurnOfTheirOwn(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	fake.events = func(taskID string) []*podiumv1.TaskEvent {
		return []*podiumv1.TaskEvent{messageEvent(taskID, 1, conductor.OutFinal, "answer from "+taskID)}
	}
	src := fakesource.New(conductor.SourceLinear)
	t.Cleanup(src.Close)
	start(t, st, fake, src)
	ctx := context.Background()
	require.NoError(t, st.UpsertIdentity(ctx, store.Identity{
		Login: "bob@acme.com", Provider: store.ProviderWeb, ExternalID: "bob@acme.com",
	}))
	key := "linear:session:s-3"

	require.NoError(t, src.Send(ctx, linearPrompt("s-3", "first", testSpeaker, "u-1")))
	waitFor(t, 30*time.Second, "alice's answer", func() bool {
		return len(posts(src.Records(), conductor.OutFinal)) == 1
	})
	require.NoError(t, src.Send(ctx, linearPrompt("s-3", "and mine", "bob@acme.com", "u-2")))
	waitFor(t, 30*time.Second, "bob's reply to be queued", func() bool { return queued(t, st, key) == 1 })
	assert.Empty(t, fake.Injects(), "bob's words never go into alice's task")

	release()
	waitFor(t, 60*time.Second, "bob's own turn", func() bool {
		return len(startedBy(t, st, key)) == 2 && turnStatus(st, key) == store.TurnSucceeded
	})
	assert.Equal(t, []string{testSpeaker, "bob@acme.com"}, startedBy(t, st, key))
}

func contains(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

func chatIDsOf(cs []store.Chat) []string {
	out := make([]string, 0, len(cs))
	for _, c := range cs {
		out = append(out, c.ID)
	}
	return out
}

// setPolicy stores an identity policy, with the fields it does not name at their defaults.
func setPolicy(t *testing.T, st *store.Store, p store.IdentityPolicy) {
	t.Helper()
	_, err := st.PutIdentityPolicy(context.Background(), p)
	require.NoError(t, err)
}

// With Slack outsiders answered, a mention from somebody not in Podium runs, as nobody: no
// refusal, a task, and still nobody recorded as them.
func TestASlackOutsiderIsAnsweredWhenThePolicySaysSo(t *testing.T) {
	st := newStore(t)
	setPolicy(t, st, store.IdentityPolicy{SlackOutsiders: store.OutsidersAnswer})
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceSlack)
	src.Mirrors()
	t.Cleanup(src.Close)
	start(t, st, fake, src)

	ctx := context.Background()
	ev := strangerSlack("C1/60.1", "what is the plan?")
	require.NoError(t, src.Send(ctx, ev))
	waitFor(t, 30*time.Second, "a task to be created", func() bool { return len(fake.Specs()) == 1 })
	assert.NotContains(t, reactions(src.Records()), string(conductor.ReactionRefused))
	_, err := st.IdentityLogin(ctx, store.ProviderSlack, "T1/U666")
	require.ErrorIs(t, err, store.ErrNotFound, "answering a stranger does not make them anybody")
}

// With Linear outsiders on "fixed", an issue somebody outside Podium delegates is worked on,
// and nothing else they say is: a mention of theirs is still refused.
func TestALinearOutsidersDelegationRunsAndTheirMentionIsRefused(t *testing.T) {
	st := newStore(t)
	setPolicy(t, st, store.IdentityPolicy{LinearOutsiders: store.OutsidersFixed})
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	src := linearAppSource()
	t.Cleanup(src.Close)
	startWith(t, st, fake, src, withAssistant(t, &answeringChatHost{answer: "unused"}))

	ctx := context.Background()
	ev := delegationOpening("s-70", "a-70", "OPS-9 — The page is blank", "OPS")
	ev.Login, ev.Author = "mallory@acme.com", "mallory@acme.com"
	ev.SpeakerID = store.LinearExternalID("org-1", "u-666")
	require.NoError(t, src.Send(ctx, ev))
	waitFor(t, 30*time.Second, "the claimed playbook's task", func() bool { return len(fake.Specs()) == 1 })
	brief := decodeBrief(t, fake.Specs()[0])
	assert.Equal(t, "OPS-9 — The page is blank", brief.Instruction, "the issue, as Podium words it")
	waitFor(t, 30*time.Second, "the turn to be recorded", func() bool { return len(startedBy(t, st, ev.SourceKey)) == 1 })
	assert.Equal(t, []string{""}, startedBy(t, st, ev.SourceKey), "it runs as nobody")

	mention := linearPrompt("s-71", "deploy prod", "mallory@acme.com", "u-666")
	require.NoError(t, src.Send(ctx, mention))
	waitFor(t, 30*time.Second, "the refusal", func() bool {
		return contains(reactions(src.Records()), string(conductor.ReactionRefused))
	})
	assert.Len(t, fake.Specs(), 1, "the mention ran nothing")
}

// A Stop pressed in Slack resolves the presser the way a mention does, and resolving records
// the account. Past identityHitTTL the cache is cold, so that write runs on a Stop too: it must
// carry the name and picture the row already has, not blank them.
func TestASlackStopKeepsTheNameAndPictureOfWhoPressedIt(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.SourceSlack)
	t.Cleanup(src.Close)
	r := start(t, st, fake, src)
	ctx := context.Background()
	require.NoError(t, st.UpsertIdentity(ctx, store.Identity{
		Login: "dana@acme.com", Provider: store.ProviderWeb, ExternalID: "dana@acme.com",
	}))
	require.NoError(t, st.UpsertIdentity(ctx, store.Identity{
		Login: "dana@acme.com", Provider: store.ProviderSlack, ExternalID: "T1/U_DANA",
		DisplayName: "Dana", AvatarURL: "https://avatars.example/dana.png",
	}))

	// The conductor has never seen this account in this process: a cold cache, as it is for
	// somebody whose last mention was more than identityHitTTL ago.
	login := r.cond.SlackLogin(ctx, "T1/U_DANA", "dana@acme.com", "Dana", "https://avatars.example/dana.png")
	require.Equal(t, "dana@acme.com", login)

	ids, err := st.IdentitiesOf(ctx, []string{"dana@acme.com"})
	require.NoError(t, err)
	var slackID *store.Identity
	for i := range ids {
		if ids[i].Provider == store.ProviderSlack {
			slackID = &ids[i]
		}
	}
	require.NotNil(t, slackID, "the Slack account is still recorded")
	assert.Equal(t, "Dana", slackID.DisplayName)
	assert.Equal(t, "https://avatars.example/dana.png", slackID.AvatarURL)
}
