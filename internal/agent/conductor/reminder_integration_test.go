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
