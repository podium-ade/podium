//go:build integration

package conductor_test

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/chat"
	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/conductor/fakesource"
	"github.com/podium-ade/podium/internal/agent/reminders"
	"github.com/podium-ade/podium/internal/agent/store"
)

// A reminder set in a web chat is said there by the conductor, once, after the turn running in
// the chat has ended, and is in its owner's inbox from the moment it came due.
func TestAReminderIsSaidInItsChatOnceTheChatIsFree(t *testing.T) {
	ctx := context.Background()
	st := newStore(t)
	fake := newFakePodium(t)
	web, err := chat.New(chat.Options{Store: st, DisplayName: "Podium", UIURL: "https://podium.example/"})
	require.NoError(t, err)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)
	r := startWith(t, st, fake, src, func(o *conductor.Options) {
		o.Sources = append(o.Sources, web)
		o.Mirror = web
	})

	c, err := st.CreateChat(ctx, testSpeaker, "Release")
	require.NoError(t, err)
	now := time.Now().UTC()
	rem, err := st.CreateReminder(ctx, testSpeaker, store.ReminderDraft{
		Note: "check that #42's CI went green", DueAt: now, ChatID: c.ID, SourceKind: conductor.SourceChat, Ref: c.ID,
	}, now)
	require.NoError(t, err)

	// A turn is running in the chat.
	sess, err := st.UpsertSession(ctx, store.Session{
		SourceKind: conductor.SourceChat, SourceKey: store.ChatSourceKey(c.ID), Profile: "podium",
	})
	require.NoError(t, err)
	turn, err := st.CreateTurnFor(ctx, sess.ID, c.ID, testSpeaker, store.Backend{})
	require.NoError(t, err)
	// The conductor above is still starting, and startup recovery fails any host turn with no
	// task that it can take the lease of, because a restart means it is not running. This one is
	// running, in the sense the test needs, so another replica holds it as it would.
	held, err := st.AcquireLease(ctx, conductor.TurnLeaseForTest(turn.ID), "another-replica", time.Hour)
	require.NoError(t, err)
	require.True(t, held)

	clock := now.Add(time.Second)
	sched, err := reminders.New(reminders.Options{
		Store: st, Poster: r.cond, Logger: quietLogger(), Now: func() time.Time { return clock },
	})
	require.NoError(t, err)

	sched.Tick(ctx)
	msgs, err := st.ListChatMessages(ctx, c.ID, 0)
	require.NoError(t, err)
	assert.Empty(t, msgs, "never said over a turn")
	inbox, err := st.ListNotifications(ctx, testSpeaker, true, 10)
	require.NoError(t, err)
	require.Len(t, inbox, 1, "in the inbox at its time all the same")
	assert.Equal(t, store.NotifyReminder, inbox[0].Kind)
	assert.Equal(t, rem.ID, inbox[0].ReminderID)
	got, err := st.GetReminder(ctx, rem.ID)
	require.NoError(t, err)
	assert.Equal(t, store.ReminderPending, got.Status)

	// The turn ends; the next tick says it.
	require.NoError(t, st.FinishTurn(ctx, turn.ID, store.TurnSucceeded, nil, nil, "done"))
	clock = clock.Add(15 * time.Second)
	sched.Tick(ctx)
	msgs, err = st.ListChatMessages(ctx, c.ID, 0)
	require.NoError(t, err)
	require.Len(t, msgs, 1)
	assert.Equal(t, store.RoleAssistant, msgs[0].Role)
	assert.Equal(t, "⏰ Reminder: check that #42's CI went green", msgs[0].Text)
	got, err = st.GetReminder(ctx, rem.ID)
	require.NoError(t, err)
	assert.Equal(t, store.ReminderFired, got.Status)

	// Fired once: later ticks say nothing more, and the inbox still has one item.
	clock = clock.Add(time.Hour)
	sched.Tick(ctx)
	msgs, err = st.ListChatMessages(ctx, c.ID, 0)
	require.NoError(t, err)
	assert.Len(t, msgs, 1)
	inbox, err = st.ListNotifications(ctx, testSpeaker, false, 10)
	require.NoError(t, err)
	assert.Len(t, inbox, 1)
}

// reminderTurn is a person's turn in a web chat, with the token its tools are called with.
func reminderTurn(t *testing.T, st *store.Store, cond *conductor.Conductor, web *chat.Source, login string) (store.Chat, string) {
	t.Helper()
	ctx := context.Background()
	c, err := st.CreateChat(ctx, testSpeaker, "Release")
	require.NoError(t, err)
	sess, err := st.UpsertSession(ctx, store.Session{
		SourceKind: conductor.SourceChat, SourceKey: store.ChatSourceKey(c.ID), Profile: "podium",
	})
	require.NoError(t, err)
	token, err := cond.MintPersonTurnTokenForTest(sess.ID, "turn_rmd_1", c.ID, web, login)
	require.NoError(t, err)
	return c, token
}

// The assistant sets a reminder for the person it answers, in the conversation it is in, and
// lists, moves and cancels it; nobody else's are touched, and a turn nobody is behind may not.
func TestTheAssistantSetsListsMovesAndCancelsAReminder(t *testing.T) {
	ctx := context.Background()
	st := newStore(t)
	fake := newFakePodium(t)
	web, err := chat.New(chat.Options{Store: st, DisplayName: "Podium", UIURL: "https://podium.example/"})
	require.NoError(t, err)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)
	r := startWith(t, st, fake, src, func(o *conductor.Options) {
		o.Sources = append(o.Sources, web)
		o.Mirror = web
	})
	c, token := reminderTurn(t, st, r.cond, web, testSpeaker)

	msg, err := r.cond.CallReminderTool(ctx, token, conductor.CreateReminderTool.Name, conductor.ReminderRequest{
		Note: "check that #42's CI went green", In: "2h", Timezone: "America/Toronto",
	})
	require.NoError(t, err)
	assert.Contains(t, msg, "Set reminder rmd_")
	assert.Contains(t, msg, "(in 2 hours)")
	mine, err := st.ListReminders(ctx, testSpeaker, store.ReminderFilter{})
	require.NoError(t, err)
	require.Len(t, mine, 1)
	rem := mine[0]
	assert.Equal(t, c.ID, rem.ChatID)
	assert.Equal(t, conductor.SourceChat, rem.SourceKind)
	assert.Equal(t, c.ID, rem.Ref)
	assert.Equal(t, "America/Toronto", rem.Timezone)
	assert.Equal(t, store.ReminderNudge, rem.Mode)
	assert.WithinDuration(t, time.Now().Add(2*time.Hour), rem.DueAt, 2*time.Minute)

	msg, err = r.cond.CallReminderTool(ctx, token, conductor.ListRemindersTool.Name, conductor.ReminderRequest{})
	require.NoError(t, err)
	assert.Contains(t, msg, "It is now ")
	assert.Contains(t, msg, rem.ID)

	msg, err = r.cond.CallReminderTool(ctx, token, conductor.RescheduleReminderTool.Name, conductor.ReminderRequest{
		ID: rem.ID, At: "2099-01-02T09:00",
	})
	require.Error(t, err, "more than a year ahead")
	assert.ErrorIs(t, err, conductor.ErrInvalidReminderCall)
	msg, err = r.cond.CallReminderTool(ctx, token, conductor.RescheduleReminderTool.Name, conductor.ReminderRequest{
		ID: rem.ID, In: "1d",
	})
	require.NoError(t, err)
	assert.Contains(t, msg, "Moved reminder "+rem.ID)
	moved, err := st.GetReminder(ctx, rem.ID)
	require.NoError(t, err)
	assert.Equal(t, "America/Toronto", moved.Timezone, "a move with no timezone keeps the reminder's")

	// "Remind me every day at 9 to check PRs": one reminder that repeats, which one cancel ends.
	msg, err = r.cond.CallReminderTool(ctx, token, conductor.CreateReminderTool.Name, conductor.ReminderRequest{
		Note: "check PRs", Schedule: "0 9 * * *", Timezone: "America/Toronto",
	})
	require.NoError(t, err)
	assert.Contains(t, msg, "repeats every day at 09:00 (America/Toronto), first ")
	mine, err = st.ListReminders(ctx, testSpeaker, store.ReminderFilter{})
	require.NoError(t, err)
	require.Len(t, mine, 2)
	daily := mine[0]
	if !daily.Repeats() {
		daily = mine[1]
	}
	msg, err = r.cond.CallReminderTool(ctx, token, conductor.ListRemindersTool.Name, conductor.ReminderRequest{})
	require.NoError(t, err)
	assert.Contains(t, msg, "repeats every day at 09:00")
	msg, err = r.cond.CallReminderTool(ctx, token, conductor.RescheduleReminderTool.Name, conductor.ReminderRequest{ID: daily.ID, In: "1h"})
	require.NoError(t, err)
	assert.Contains(t, msg, "After that it repeats every day at 09:00 (America/Toronto)")
	msg, err = r.cond.CallReminderTool(ctx, token, conductor.RescheduleReminderTool.Name, conductor.ReminderRequest{ID: daily.ID, Schedule: "0 9 * * 1-5"})
	require.NoError(t, err)
	assert.Contains(t, msg, "repeats weekdays at 09:00 (America/Toronto)")
	for _, bad := range []conductor.ReminderRequest{
		{Note: "x", Schedule: "* * * * *"}, {Note: "x", Schedule: "0 9 * * *", In: "1h"}, {Note: "x", Schedule: "0 9 * * *", FollowUp: true},
	} {
		_, err = r.cond.CallReminderTool(ctx, token, conductor.CreateReminderTool.Name, bad)
		assert.ErrorIs(t, err, conductor.ErrInvalidReminderCall)
	}
	msg, err = r.cond.CallReminderTool(ctx, token, conductor.CancelReminderTool.Name, conductor.ReminderRequest{ID: daily.ID})
	require.NoError(t, err)
	assert.Contains(t, msg, "It will not be said again")

	// No host runtime here: a follow-up cannot run, and the tool says so.
	_, err = r.cond.CallReminderTool(ctx, token, conductor.CreateReminderTool.Name, conductor.ReminderRequest{
		Note: "x", In: "1h", FollowUp: true,
	})
	assert.ErrorIs(t, err, conductor.ErrInvalidReminderCall)

	// Somebody else's turn does not see or touch it.
	_, other := reminderTurn(t, st, r.cond, web, "bo@acme.com")
	_, err = r.cond.CallReminderTool(ctx, other, conductor.CancelReminderTool.Name, conductor.ReminderRequest{ID: rem.ID})
	assert.ErrorIs(t, err, conductor.ErrInvalidReminderCall)
	msg, err = r.cond.CallReminderTool(ctx, other, conductor.ListRemindersTool.Name, conductor.ReminderRequest{})
	require.NoError(t, err)
	assert.NotContains(t, msg, rem.ID)

	msg, err = r.cond.CallReminderTool(ctx, token, conductor.CancelReminderTool.Name, conductor.ReminderRequest{ID: rem.ID})
	require.NoError(t, err)
	assert.Contains(t, msg, "Cancelled reminder "+rem.ID)

	// A turn nobody in Podium is behind may not set one.
	_, nobody := reminderTurn(t, st, r.cond, web, "")
	_, err = r.cond.CallReminderTool(ctx, nobody, conductor.CreateReminderTool.Name, conductor.ReminderRequest{Note: "x", In: "1h"})
	assert.ErrorIs(t, err, conductor.ErrNoReminderHere)
	_, err = r.cond.CallReminderTool(ctx, "not-a-token", conductor.ListRemindersTool.Name, conductor.ReminderRequest{})
	assert.ErrorIs(t, err, conductor.ErrNoTurn)
}

// A follow-up starts a turn in the conversation the reminder was set in, as its owner, after
// the reminder's line, and the turn is the reminder's.
func TestAFollowUpStartsATurnInItsChatAsItsOwner(t *testing.T) {
	ctx := context.Background()
	st := newStore(t)
	fake := newFakePodium(t)
	web, err := chat.New(chat.Options{Store: st, DisplayName: "Podium", UIURL: "https://podium.example/"})
	require.NoError(t, err)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)
	r := startWith(t, st, fake, src, func(o *conductor.Options) {
		o.Sources = append(o.Sources, web)
		o.Mirror = web
		o.Host = hostRuntime(t, "sk-test")
	})
	c, token := reminderTurn(t, st, r.cond, web, testSpeaker)

	_, err = r.cond.CallReminderTool(ctx, token, conductor.CreateReminderTool.Name, conductor.ReminderRequest{
		Note: "check whether #42's CI went green and tell me", In: "1m", FollowUp: true,
	})
	require.NoError(t, err)
	mine, err := st.ListReminders(ctx, testSpeaker, store.ReminderFilter{})
	require.NoError(t, err)
	require.Len(t, mine, 1)
	rem := mine[0]
	assert.Equal(t, store.ReminderFollowUp, rem.Mode)

	clock := rem.DueAt.Add(time.Second)
	sched, err := reminders.New(reminders.Options{
		Store: st, Poster: r.cond, FollowUps: web, Logger: quietLogger(), Now: func() time.Time { return clock },
	})
	require.NoError(t, err)
	sched.Tick(ctx)

	var linked store.Reminder
	waitFor(t, 30*time.Second, "the follow-up's turn to be linked", func() bool {
		linked, err = st.GetReminder(ctx, rem.ID)
		return err == nil && linked.TurnID != ""
	})
	assert.Equal(t, store.ReminderFired, linked.Status)
	turn, err := st.GetTurn(ctx, linked.TurnID)
	require.NoError(t, err)
	assert.Equal(t, testSpeaker, turn.StartedBy, "the follow-up is its owner's")
	sess, err := st.GetSession(ctx, turn.SessionID)
	require.NoError(t, err)
	assert.Equal(t, store.ChatSourceKey(c.ID), sess.SourceKey, "in the conversation it was set in")

	msgs, err := st.ListChatMessages(ctx, c.ID, 0)
	require.NoError(t, err)
	require.NotEmpty(t, msgs)
	assert.Equal(t, "⏰ Reminder: check whether #42's CI went green and tell me\n\nFollowing up on it now.", msgs[0].Text)
	for _, m := range msgs {
		assert.NotEqual(t, store.RoleUser, m.Role, "the note is nobody's message in the record")
	}
}
