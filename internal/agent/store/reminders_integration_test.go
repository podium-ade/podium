//go:build integration

package store

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAReminderIsClaimedOnceAndFiresIntoTheInboxOnce(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	chat, err := s.CreateChat(ctx, "ana@acme.com", "release")
	require.NoError(t, err)

	r, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{
		Note: "check that #42's CI went green", DueAt: now.Add(time.Minute), Timezone: "America/Toronto",
		ChatID: chat.ID, SourceKind: "chat", Ref: chat.ID,
	}, now)
	require.NoError(t, err)
	assert.Equal(t, ReminderNudge, r.Mode)
	assert.Equal(t, ReminderPending, r.Status)
	assert.True(t, r.InConversation())

	// Not due yet.
	due, err := s.ClaimDueReminders(ctx, now, time.Minute, 10)
	require.NoError(t, err)
	assert.Empty(t, due)

	later := now.Add(2 * time.Minute)
	due, err = s.ClaimDueReminders(ctx, later, time.Minute, 10)
	require.NoError(t, err)
	require.Len(t, due, 1)
	assert.Equal(t, r.ID, due[0].ID)

	// Claimed: a second tick inside the claim takes nothing, one after it takes it again.
	again, err := s.ClaimDueReminders(ctx, later.Add(30*time.Second), time.Minute, 10)
	require.NoError(t, err)
	assert.Empty(t, again)
	again, err = s.ClaimDueReminders(ctx, later.Add(2*time.Minute), time.Minute, 10)
	require.NoError(t, err)
	assert.Len(t, again, 1)

	put, err := s.NotifyReminder(ctx, due[0])
	require.NoError(t, err)
	assert.True(t, put)
	put, err = s.NotifyReminder(ctx, due[0])
	require.NoError(t, err)
	assert.False(t, put, "a delivery made again is not a second inbox item")

	require.NoError(t, s.FinishReminder(ctx, r.ID, ReminderFired, ""))
	got, err := s.GetReminder(ctx, r.ID)
	require.NoError(t, err)
	assert.Equal(t, ReminderFired, got.Status)
	require.NotNil(t, got.FiredAt)

	inbox, err := s.ListNotifications(ctx, "ana@acme.com", true, 10)
	require.NoError(t, err)
	require.Len(t, inbox, 1)
	assert.Equal(t, NotifyReminder, inbox[0].Kind)
	assert.Equal(t, chat.ID, inbox[0].ChatID)
	assert.Equal(t, "release", inbox[0].ChatTitle)
	assert.Equal(t, r.ID, inbox[0].ReminderID)
	assert.Equal(t, "check that #42's CI went green", inbox[0].Detail)

	// Fired: no tick takes it again.
	again, err = s.ClaimDueReminders(ctx, later.Add(time.Hour), time.Minute, 10)
	require.NoError(t, err)
	assert.Empty(t, again)
}

func TestAReminderWithNoConversationIsInTheInboxAlone(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()

	r, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{
		Note: "renew the domain", DueAt: now, SlackDM: true,
	}, now)
	require.NoError(t, err)
	assert.False(t, r.InConversation())
	assert.True(t, r.SlackDM)
	assert.Equal(t, "UTC", r.Timezone)

	_, err = s.NotifyReminder(ctx, r)
	require.NoError(t, err)
	inbox, err := s.ListNotifications(ctx, "ana@acme.com", false, 10)
	require.NoError(t, err)
	require.Len(t, inbox, 1)
	assert.Empty(t, inbox[0].ChatID)
	assert.Empty(t, inbox[0].ChatTitle)
	assert.Equal(t, "renew the domain", inbox[0].Detail)

	// Nobody else sees it.
	theirs, err := s.ListNotifications(ctx, "bo@acme.com", false, 10)
	require.NoError(t, err)
	assert.Empty(t, theirs)
}

func TestAReminderRefusesWhatItWillNotHold(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	chat, err := s.CreateChat(ctx, "ana@acme.com", "c")
	require.NoError(t, err)

	for name, d := range map[string]ReminderDraft{
		"no note":             {Note: " ", DueAt: now.Add(time.Hour)},
		"no time":             {Note: "x"},
		"in the past":         {Note: "x", DueAt: now.Add(-time.Hour)},
		"over a year ahead":   {Note: "x", DueAt: now.Add(400 * 24 * time.Hour)},
		"not a timezone":      {Note: "x", DueAt: now.Add(time.Hour), Timezone: "Mars/Olympus"},
		"not a mode":          {Note: "x", DueAt: now.Add(time.Hour), Mode: "shout"},
		"half a conversation": {Note: "x", DueAt: now.Add(time.Hour), ChatID: chat.ID},
		"a follow-up nowhere": {Note: "x", DueAt: now.Add(time.Hour), Mode: ReminderFollowUp},
		"a ref with no chat":  {Note: "x", DueAt: now.Add(time.Hour), SourceKind: "chat", Ref: "r"},
	} {
		_, err := s.CreateReminder(ctx, "ana@acme.com", d, now)
		assert.ErrorIs(t, err, ErrInvalidReminder, name)
	}

	// A moment that has only just gone by is now.
	_, err = s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "x", DueAt: now.Add(-time.Minute)}, now)
	assert.NoError(t, err)
}

func TestAPersonMayHaveOnlySoManyRemindersWaiting(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	for i := 0; i < MaxPendingReminders; i++ {
		_, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "x", DueAt: now.Add(time.Hour)}, now)
		require.NoError(t, err)
	}
	_, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "one more", DueAt: now.Add(time.Hour)}, now)
	assert.ErrorIs(t, err, ErrInvalidReminder)
	// Somebody else's count is their own.
	_, err = s.CreateReminder(ctx, "bo@acme.com", ReminderDraft{Note: "x", DueAt: now.Add(time.Hour)}, now)
	assert.NoError(t, err)
}

func TestAReminderIsCancelledAndSnoozedOnlyByItsOwner(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	r, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "standup notes", DueAt: now}, now)
	require.NoError(t, err)

	_, err = s.CancelReminder(ctx, "bo@acme.com", r.ID)
	assert.ErrorIs(t, err, ErrNotFound)
	_, err = s.RescheduleReminder(ctx, "bo@acme.com", r.ID, ReminderMove{DueAt: now.Add(time.Hour)}, now)
	assert.ErrorIs(t, err, ErrNotFound)

	// It fires, and is snoozed an hour: armed again, and out of the inbox until it fires again.
	due, err := s.ClaimDueReminders(ctx, now.Add(time.Second), time.Minute, 10)
	require.NoError(t, err)
	require.Len(t, due, 1)
	_, err = s.NotifyReminder(ctx, due[0])
	require.NoError(t, err)
	require.NoError(t, s.FinishReminder(ctx, r.ID, ReminderFired, ""))

	snoozed, err := s.RescheduleReminder(ctx, "ana@acme.com", r.ID, ReminderMove{DueAt: now.Add(time.Hour), Timezone: "Europe/Madrid"}, now)
	require.NoError(t, err)
	assert.Equal(t, ReminderPending, snoozed.Status)
	assert.Nil(t, snoozed.FiredAt)
	assert.Equal(t, "Europe/Madrid", snoozed.Timezone)
	inbox, err := s.ListNotifications(ctx, "ana@acme.com", false, 10)
	require.NoError(t, err)
	assert.Empty(t, inbox)

	due, err = s.ClaimDueReminders(ctx, now.Add(61*time.Minute), time.Minute, 10)
	require.NoError(t, err)
	require.Len(t, due, 1)
	put, err := s.NotifyReminder(ctx, due[0])
	require.NoError(t, err)
	assert.True(t, put, "the snoozed firing is news")

	// Cancelled, it cannot be snoozed or cancelled again.
	r2, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "y", DueAt: now.Add(time.Hour)}, now)
	require.NoError(t, err)
	cancelled, err := s.CancelReminder(ctx, "ana@acme.com", r2.ID)
	require.NoError(t, err)
	assert.Equal(t, ReminderCancelled, cancelled.Status)
	_, err = s.CancelReminder(ctx, "ana@acme.com", r2.ID)
	assert.ErrorIs(t, err, ErrNotFound)
	_, err = s.RescheduleReminder(ctx, "ana@acme.com", r2.ID, ReminderMove{DueAt: now.Add(2 * time.Hour)}, now)
	assert.ErrorIs(t, err, ErrNotFound)

	pending, err := s.ListReminders(ctx, "ana@acme.com", ReminderFilter{Limit: 10})
	require.NoError(t, err)
	require.Len(t, pending, 1)
	assert.Equal(t, r.ID, pending[0].ID)
	all, err := s.ListReminders(ctx, "ana@acme.com", ReminderFilter{IncludeDone: true, Limit: 10})
	require.NoError(t, err)
	assert.Len(t, all, 2)
}

func TestARemindersChatGoingTakesTheReminder(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	chat, err := s.CreateChat(ctx, "ana@acme.com", "c")
	require.NoError(t, err)
	r, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{
		Note: "x", DueAt: now.Add(time.Hour), ChatID: chat.ID, SourceKind: "chat", Ref: chat.ID,
	}, now)
	require.NoError(t, err)
	require.NoError(t, s.DeleteChat(ctx, chat.ID, "ana@acme.com", false))
	_, err = s.GetReminder(ctx, r.ID)
	assert.ErrorIs(t, err, ErrNotFound)
}

// A follow-up's turn is counted with its owner's routines, and in the hour's follow-ups.
func TestAFollowUpsSpendIsCountedWithItsOwnersRoutines(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	chat, err := s.CreateChat(ctx, "ana@acme.com", "c")
	require.NoError(t, err)
	r, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{
		Note: "check CI", Mode: ReminderFollowUp, DueAt: now, ChatID: chat.ID, SourceKind: "chat", Ref: chat.ID,
	}, now)
	require.NoError(t, err)
	sess, err := s.UpsertSession(ctx, Session{SourceKind: "chat", SourceKey: ChatSourceKey(chat.ID), Profile: "podium"})
	require.NoError(t, err)
	turn, err := s.CreateTurnFor(ctx, sess.ID, chat.ID, "ana@acme.com", Backend{})
	require.NoError(t, err)
	one := 1
	cost := 0.75
	require.NoError(t, s.FinishTurn(ctx, turn.ID, TurnSucceeded, &one, &cost, "done"))

	spent, err := s.PersonRoutineSpendSince(ctx, "ana@acme.com", now.Add(-time.Hour))
	require.NoError(t, err)
	assert.Zero(t, spent, "not a follow-up's until it is linked")
	require.NoError(t, s.LinkReminderTurn(ctx, r.ID, turn.ID))
	spent, err = s.PersonRoutineSpendSince(ctx, "ana@acme.com", now.Add(-time.Hour))
	require.NoError(t, err)
	assert.InDelta(t, 0.75, spent, 1e-9)
	theirs, err := s.PersonRoutineSpendSince(ctx, "bo@acme.com", now.Add(-time.Hour))
	require.NoError(t, err)
	assert.Zero(t, theirs)

	n, err := s.CountFollowUpsSince(ctx, "ana@acme.com", now.Add(-time.Hour))
	require.NoError(t, err)
	assert.Zero(t, n, "not fired yet")
	_, err = s.ClaimDueReminders(ctx, now.Add(time.Second), time.Minute, 10)
	require.NoError(t, err)
	require.NoError(t, s.FinishReminder(ctx, r.ID, ReminderFired, ""))
	n, err = s.CountFollowUpsSince(ctx, "ana@acme.com", now.Add(-time.Hour))
	require.NoError(t, err)
	assert.Equal(t, 1, n)
	got, err := s.GetReminder(ctx, r.ID)
	require.NoError(t, err)
	assert.Equal(t, turn.ID, got.TurnID)
}

func TestRemindersAreListedByConversation(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	a, err := s.CreateChat(ctx, "ana@acme.com", "a")
	require.NoError(t, err)
	b, err := s.CreateChat(ctx, "ana@acme.com", "b")
	require.NoError(t, err)
	for _, c := range []Chat{a, a, b} {
		_, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{
			Note: "x", DueAt: now.Add(time.Hour), ChatID: c.ID, SourceKind: "chat", Ref: c.ID,
		}, now)
		require.NoError(t, err)
	}
	inA, err := s.ListReminders(ctx, "ana@acme.com", ReminderFilter{ChatID: a.ID})
	require.NoError(t, err)
	assert.Len(t, inA, 2)
	all, err := s.ListReminders(ctx, "ana@acme.com", ReminderFilter{})
	require.NoError(t, err)
	assert.Len(t, all, 3)
}

func TestAPersonsReminderPrefsAreTheirsAndDefaultToNone(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()

	p, err := s.GetReminderPrefs(ctx, "ana@acme.com")
	require.NoError(t, err)
	assert.False(t, p.SlackDM, "nobody is sent every reminder on Slack until they ask")

	p, err = s.SetReminderPrefs(ctx, "ana@acme.com", ReminderPrefs{SlackDM: true})
	require.NoError(t, err)
	assert.True(t, p.SlackDM)
	p, err = s.GetReminderPrefs(ctx, "ana@acme.com")
	require.NoError(t, err)
	assert.True(t, p.SlackDM)

	other, err := s.GetReminderPrefs(ctx, "ben@acme.com")
	require.NoError(t, err)
	assert.False(t, other.SlackDM, "one person's preference is not another's")

	p, err = s.SetReminderPrefs(ctx, "ana@acme.com", ReminderPrefs{SlackDM: false})
	require.NoError(t, err)
	assert.False(t, p.SlackDM)

	assert.True(t, ReminderPrefs{SlackDM: true}.DirectMessage(Reminder{SourceKind: "chat"}))
	assert.True(t, ReminderPrefs{SlackDM: true}.DirectMessage(Reminder{}))
	assert.False(t, ReminderPrefs{SlackDM: true}.DirectMessage(Reminder{SourceKind: "slack"}))
	assert.True(t, ReminderPrefs{}.DirectMessage(Reminder{SourceKind: "slack", SlackDM: true}))
	assert.False(t, ReminderPrefs{}.DirectMessage(Reminder{SourceKind: "chat"}))
}

func TestRemindersThatAreOverAreListedMostRecentlySettledFirst(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	nextWeek, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "next week", DueAt: now.Add(7 * 24 * time.Hour)}, now)
	require.NoError(t, err)
	soon, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "soon", DueAt: now.Add(time.Minute)}, now)
	require.NoError(t, err)

	// The one for next week is cancelled first; the soon one fires after.
	_, err = s.CancelReminder(ctx, "ana@acme.com", nextWeek.ID)
	require.NoError(t, err)
	time.Sleep(20 * time.Millisecond)
	_, err = s.ClaimDueReminders(ctx, now.Add(2*time.Minute), time.Minute, 10)
	require.NoError(t, err)
	require.NoError(t, s.FinishReminder(ctx, soon.ID, ReminderFired, ""))

	list, err := s.ListReminders(ctx, "ana@acme.com", ReminderFilter{IncludeDone: true})
	require.NoError(t, err)
	require.Len(t, list, 2)
	assert.Equal(t, []string{"soon", "next week"}, []string{list[0].Note, list[1].Note},
		"what just fired comes before what was cancelled earlier, whatever each was due")
}

func TestARepeatingReminderIsOneRowAndOneInboxItemAtATime(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 1, 20, 0, 0, 0, time.UTC)
	r, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{
		Note: "check PRs", Schedule: " 0  9 * * * ", Timezone: "America/Toronto",
	}, now)
	require.NoError(t, err)
	assert.Equal(t, "0 9 * * *", r.Schedule)
	first := time.Date(2027, 1, 2, 14, 0, 0, 0, time.UTC)
	assert.Equal(t, first, r.DueAt, "first at 09:00 in Toronto")

	inbox := func() []Notification {
		ns, err := s.ListNotifications(ctx, "ana@acme.com", false, 10)
		require.NoError(t, err)
		return ns
	}
	put, err := s.NotifyReminder(ctx, r)
	require.NoError(t, err)
	assert.True(t, put)
	put, err = s.NotifyReminder(ctx, r)
	require.NoError(t, err)
	assert.False(t, put, "the same time, delivered again")
	require.Len(t, inbox(), 1)
	old := inbox()[0].ID

	require.NoError(t, s.RepeatReminder(ctx, r, first.AddDate(0, 0, 1), true, ""))
	r, err = s.GetReminder(ctx, r.ID)
	require.NoError(t, err)
	assert.Equal(t, ReminderPending, r.Status, "still waiting, for tomorrow")
	assert.Equal(t, first.AddDate(0, 0, 1), r.DueAt)
	require.NotNil(t, r.FiredAt)

	put, err = s.NotifyReminder(ctx, r)
	require.NoError(t, err)
	assert.True(t, put, "the next day is news")
	require.Len(t, inbox(), 1, "in place of the day before, unread or not")
	assert.NotEqual(t, old, inbox()[0].ID)

	// Moved this once: the series, and the timezone it is read in, stay.
	later := now.Add(48 * time.Hour)
	moved, err := s.RescheduleReminder(ctx, "ana@acme.com", r.ID, ReminderMove{DueAt: later, Timezone: "Asia/Tokyo"}, now)
	require.NoError(t, err)
	assert.Equal(t, later, moved.DueAt)
	assert.Equal(t, "0 9 * * *", moved.Schedule)
	assert.Equal(t, "America/Toronto", moved.Timezone)
	// A delivery that began before the move does not undo it.
	require.NoError(t, s.RepeatReminder(ctx, r, first.AddDate(0, 0, 5), true, ""))
	r, err = s.GetReminder(ctx, r.ID)
	require.NoError(t, err)
	assert.Equal(t, later, r.DueAt)

	weekly := "30 16 * * 5"
	moved, err = s.RescheduleReminder(ctx, "ana@acme.com", r.ID, ReminderMove{Schedule: &weekly, Timezone: "Asia/Tokyo"}, now)
	require.NoError(t, err)
	assert.Equal(t, weekly, moved.Schedule)
	assert.Equal(t, "Asia/Tokyo", moved.Timezone)
	assert.Equal(t, time.Date(2027, 1, 8, 7, 30, 0, 0, time.UTC), moved.DueAt)
	once := ""
	moved, err = s.RescheduleReminder(ctx, "ana@acme.com", r.ID, ReminderMove{DueAt: later, Schedule: &once}, now)
	require.NoError(t, err)
	assert.False(t, moved.Repeats())

	_, err = s.CancelReminder(ctx, "ana@acme.com", r.ID)
	require.NoError(t, err)
}

func TestAReminderRefusesAScheduleItWillNotKeep(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	chat, err := s.CreateChat(ctx, "ana@acme.com", "release")
	require.NoError(t, err)
	for _, expr := range []string{"*/5 * * * *", "every day", "0 9 31 2 *"} {
		_, err := s.CreateReminder(ctx, "ana@acme.com", ReminderDraft{Note: "x", Schedule: expr}, now)
		require.ErrorIs(t, err, ErrInvalidReminder, expr)
		assert.NotContains(t, err.Error(), "invalid schedule", "one prefix is enough")
	}
	in := ReminderDraft{Note: "x", Mode: ReminderFollowUp, ChatID: chat.ID, SourceKind: "chat", Ref: chat.ID}
	in.Schedule = "0 9 * * *"
	_, err = s.CreateReminder(ctx, "ana@acme.com", in, now)
	require.ErrorIs(t, err, ErrInvalidReminder)
	in.Schedule, in.DueAt = "", now.Add(time.Hour)
	r, err := s.CreateReminder(ctx, "ana@acme.com", in, now)
	require.NoError(t, err)
	daily := "0 9 * * *"
	_, err = s.RescheduleReminder(ctx, "ana@acme.com", r.ID, ReminderMove{Schedule: &daily}, now)
	require.ErrorIs(t, err, ErrInvalidReminder)
}
