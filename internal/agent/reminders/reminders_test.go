package reminders

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/chat"
	"github.com/podium-ade/podium/internal/agent/store"
)

// fakeStore is the scheduler's database in memory, claiming and settling the way the real one
// does.
type fakeStore struct {
	mu        sync.Mutex
	reminders map[string]store.Reminder
	claimed   map[string]time.Time // id → claimed until
	inbox     map[string]int       // reminder id → items put there, one for each time it came due
	notified  map[string]time.Time // reminder id → the time its last item was for
	chats     map[string]store.Chat
	sessions  map[string]string // source key → session id
	busy      map[string]bool   // session id
	failNext  error
	// followUps is how many follow-ups each owner started in the last hour, spent what they
	// spent in a day, and limits the routine limits.
	followUps map[string]int
	spent     map[string]float64
	limits    store.RoutineLimits
	// prefs is how each person wants to be told; prefsErr fails reading them.
	prefs    map[string]store.ReminderPrefs
	prefsErr error
}

func (f *fakeStore) GetReminderPrefs(_ context.Context, login string) (store.ReminderPrefs, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.prefs[login], f.prefsErr
}

func (f *fakeStore) CountFollowUpsSince(_ context.Context, owner string, _ time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.followUps[owner], nil
}

func (f *fakeStore) PersonRoutineSpendSince(_ context.Context, owner string, _ time.Time) (float64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.spent[owner], nil
}

func (f *fakeStore) GetRoutineLimits(context.Context) (store.RoutineLimits, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.limits, nil
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		reminders: map[string]store.Reminder{}, claimed: map[string]time.Time{}, inbox: map[string]int{},
		notified: map[string]time.Time{},
		chats:    map[string]store.Chat{}, sessions: map[string]string{}, busy: map[string]bool{},
		followUps: map[string]int{}, spent: map[string]float64{}, limits: store.DefaultRoutineLimits,
		prefs: map[string]store.ReminderPrefs{},
	}
}

func (f *fakeStore) add(r store.Reminder) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Status == "" {
		r.Status = store.ReminderPending
	}
	if r.Timezone == "" {
		r.Timezone = "UTC"
	}
	f.reminders[r.ID] = r
}

func (f *fakeStore) get(id string) store.Reminder {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.reminders[id]
}

func (f *fakeStore) ClaimDueReminders(_ context.Context, now time.Time, lease time.Duration, _ int) ([]store.Reminder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.Reminder
	for id, r := range f.reminders {
		if r.Status != store.ReminderPending || r.DueAt.After(now) {
			continue
		}
		if until, ok := f.claimed[id]; ok && !until.Before(now) {
			continue
		}
		f.claimed[id] = now.Add(lease)
		out = append(out, r)
	}
	return out, nil
}

func (f *fakeStore) FinishReminder(_ context.Context, id, status, failure string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := f.reminders[id]
	if r.Status != store.ReminderPending {
		return nil
	}
	r.Status, r.Failure = status, failure
	f.reminders[id] = r
	delete(f.claimed, id)
	return nil
}

func (f *fakeStore) RepeatReminder(_ context.Context, r store.Reminder, next time.Time, said bool, failure string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	cur := f.reminders[r.ID]
	if cur.Status != store.ReminderPending || !cur.DueAt.Equal(r.DueAt) {
		return nil
	}
	if said {
		at := r.DueAt
		cur.FiredAt = &at
	}
	cur.DueAt, cur.Failure = next, failure
	f.reminders[r.ID] = cur
	delete(f.claimed, r.ID)
	return nil
}

func (f *fakeStore) ReleaseReminder(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.claimed, id)
	return nil
}

func (f *fakeStore) NotifyReminder(_ context.Context, r store.Reminder) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.failNext; err != nil {
		f.failNext = nil
		return false, err
	}
	if at, ok := f.notified[r.ID]; ok && at.Equal(r.DueAt) {
		return false, nil
	}
	f.notified[r.ID] = r.DueAt
	f.inbox[r.ID]++
	return true, nil
}

func (f *fakeStore) GetChat(_ context.Context, id string) (store.Chat, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.chats[id]
	if !ok {
		return store.Chat{}, store.ErrNotFound
	}
	return c, nil
}

func (f *fakeStore) GetSessionByKey(_ context.Context, key string) (store.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, ok := f.sessions[key]
	if !ok {
		return store.Session{}, store.ErrNotFound
	}
	return store.Session{ID: id, SourceKey: key}, nil
}

func (f *fakeStore) SessionBusy(_ context.Context, id string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.busy[id], nil
}

func (f *fakeStore) setBusy(session string, busy bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.busy[session] = busy
}

type said struct{ kind, ref, text string }

type fakePoster struct {
	mu   sync.Mutex
	said []said
	err  error
}

func (p *fakePoster) PostReminder(_ context.Context, kind, ref, text string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.err != nil {
		return p.err
	}
	p.said = append(p.said, said{kind, ref, text})
	return nil
}

type fakeFollowUps struct {
	mu   sync.Mutex
	runs []chat.FollowUp
	err  error
}

func (f *fakeFollowUps) RunFollowUp(_ context.Context, fu chat.FollowUp) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.runs = append(f.runs, fu)
	return nil
}

type fakeSlack struct {
	mu   sync.Mutex
	sent []string // login|body
	err  error
}

func (*fakeSlack) Name() string { return "slack" }

func (s *fakeSlack) Notify(_ context.Context, login, _, body string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	s.sent = append(s.sent, login+"|"+body)
	return nil
}

type rig struct {
	store     *fakeStore
	poster    *fakePoster
	followUps *fakeFollowUps
	slack     *fakeSlack
	sched     *Scheduler
	now       time.Time
}

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{
		store: newFakeStore(), poster: &fakePoster{}, followUps: &fakeFollowUps{}, slack: &fakeSlack{},
		now: time.Date(2026, 12, 21, 14, 0, 0, 0, time.UTC),
	}
	var err error
	r.sched, err = New(Options{
		Store: r.store, Poster: r.poster, FollowUps: r.followUps, Slack: r.slack, PublicURL: "https://podium.example/",
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Now: func() time.Time { return r.now },
	})
	require.NoError(t, err)
	return r
}

func (r *rig) tick() { r.sched.Tick(context.Background()) }

// inChat is a reminder set in a web chat.
func (r *rig) inChat(id string, due time.Time) store.Reminder {
	chatID := "chat_" + id
	r.store.mu.Lock()
	r.store.chats[chatID] = store.Chat{ID: chatID, SourceKey: store.ChatSourceKey(chatID)}
	r.store.sessions[store.ChatSourceKey(chatID)] = "sess_" + id
	r.store.mu.Unlock()
	rem := store.Reminder{
		ID: id, OwnerLogin: "ana@acme.com", Note: "check #42's CI", Mode: store.ReminderNudge, DueAt: due,
		ChatID: chatID, SourceKind: "chat", Ref: chatID,
	}
	r.store.add(rem)
	return rem
}

func TestAReminderFiresOnceIntoItsConversationAndTheInbox(t *testing.T) {
	r := newRig(t)
	r.inChat("rmd_1", r.now.Add(time.Minute))

	r.tick()
	assert.Empty(t, r.poster.said, "not due yet")

	r.now = r.now.Add(time.Minute)
	r.tick()
	require.Len(t, r.poster.said, 1)
	assert.Equal(t, said{"chat", "chat_rmd_1", "⏰ Reminder: check #42's CI"}, r.poster.said[0])
	assert.Equal(t, 1, r.store.inbox["rmd_1"])
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_1").Status)
	assert.Empty(t, r.slack.sent, "a reminder in a conversation sends no direct message unless asked")

	r.now = r.now.Add(time.Hour)
	r.tick()
	assert.Len(t, r.poster.said, 1, "fired once")
}

func TestABusyConversationKeepsTheReminderUntilItIsFree(t *testing.T) {
	r := newRig(t)
	r.inChat("rmd_1", r.now)
	r.store.setBusy("sess_rmd_1", true)

	r.tick()
	assert.Empty(t, r.poster.said, "never said over a turn")
	assert.Equal(t, 1, r.store.inbox["rmd_1"], "in the inbox at its time all the same")
	assert.Equal(t, store.ReminderPending, r.store.get("rmd_1").Status)

	r.now = r.now.Add(10 * time.Minute)
	r.tick()
	assert.Empty(t, r.poster.said)

	r.store.setBusy("sess_rmd_1", false)
	r.tick()
	require.Len(t, r.poster.said, 1)
	assert.Contains(t, r.poster.said[0].text, "(This was for Mon 21 Dec 14:00 UTC, 10 minutes ago.)")
	assert.Equal(t, 1, r.store.inbox["rmd_1"], "one inbox item however often it was tried")
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_1").Status)
}

func TestAConversationBusyForADayIsGivenUpOn(t *testing.T) {
	r := newRig(t)
	r.inChat("rmd_1", r.now)
	r.store.setBusy("sess_rmd_1", true)
	r.tick()

	r.now = r.now.Add(MaxWait)
	r.tick()
	got := r.store.get("rmd_1")
	assert.Equal(t, store.ReminderFailed, got.Status)
	assert.Equal(t, "its conversation was busy for a day", got.Failure)
	assert.Empty(t, r.poster.said)
	assert.Equal(t, 1, r.store.inbox["rmd_1"])
}

func TestASourceThatIsNotConnectedIsTriedAgain(t *testing.T) {
	r := newRig(t)
	r.inChat("rmd_1", r.now)
	r.poster.err = errors.New("slack is not connected")
	r.tick()
	assert.Equal(t, store.ReminderPending, r.store.get("rmd_1").Status)

	r.poster.err = nil
	r.tick()
	assert.Len(t, r.poster.said, 1)
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_1").Status)
}

func TestAReminderWhoseConversationWentIsGivenUp(t *testing.T) {
	r := newRig(t)
	r.inChat("rmd_1", r.now)
	deleted := r.now
	r.store.mu.Lock()
	c := r.store.chats["chat_rmd_1"]
	c.DeletedAt = &deleted
	r.store.chats["chat_rmd_1"] = c
	r.store.mu.Unlock()

	r.tick()
	assert.Equal(t, store.ReminderFailed, r.store.get("rmd_1").Status)
	assert.Empty(t, r.poster.said)
}

func TestAReminderFromThePageGoesToTheInboxAndToSlackWhenAsked(t *testing.T) {
	r := newRig(t)
	r.store.add(store.Reminder{ID: "rmd_dm", OwnerLogin: "ana@acme.com", Note: "renew the domain", DueAt: r.now, SlackDM: true})
	r.store.add(store.Reminder{ID: "rmd_quiet", OwnerLogin: "ana@acme.com", Note: "water the plants", DueAt: r.now})

	r.tick()
	assert.Empty(t, r.poster.said)
	assert.Equal(t, 1, r.store.inbox["rmd_dm"])
	assert.Equal(t, 1, r.store.inbox["rmd_quiet"])
	assert.Equal(t, []string{"ana@acme.com|renew the domain\n\nhttps://podium.example/notifications"}, r.slack.sent)
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_dm").Status)
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_quiet").Status)
}

func TestASlackMessageThatFailsLeavesTheReminderInTheInbox(t *testing.T) {
	r := newRig(t)
	r.slack.err = errors.New("slack is not connected")
	r.store.add(store.Reminder{ID: "rmd_dm", OwnerLogin: "ana@acme.com", Note: "x", DueAt: r.now, SlackDM: true})
	r.tick()
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_dm").Status)
	assert.Equal(t, 1, r.store.inbox["rmd_dm"])
}

func TestASlackMessageGoesOnceThoughTheConversationMadeItWait(t *testing.T) {
	r := newRig(t)
	rem := r.inChat("rmd_1", r.now)
	rem.SlackDM = true
	r.store.add(rem)
	r.store.setBusy("sess_rmd_1", true)
	r.tick()
	r.tick()
	r.store.setBusy("sess_rmd_1", false)
	r.tick()
	assert.Len(t, r.slack.sent, 1)
	assert.Equal(t, "ana@acme.com|check #42's CI\n\nhttps://podium.example/agent/chat/chat_rmd_1", r.slack.sent[0])
}

func TestAPersonWhoWantsEveryReminderOnSlackGetsThoseSetInAChatOrLinear(t *testing.T) {
	r := newRig(t)
	r.store.prefs["ana@acme.com"] = store.ReminderPrefs{SlackDM: true}
	r.inChat("rmd_chat", r.now)
	linear := r.inChat("rmd_linear", r.now)
	linear.SourceKind, linear.Ref = "linear", "ENG-142"
	r.store.add(linear)
	r.store.add(store.Reminder{ID: "rmd_inbox", OwnerLogin: "ana@acme.com", Note: "renew the domain", DueAt: r.now})
	r.tick()
	assert.ElementsMatch(t, []string{
		"ana@acme.com|check #42's CI\n\nhttps://podium.example/agent/chat/chat_rmd_chat",
		"ana@acme.com|check #42's CI\n\nhttps://podium.example/agent/chat/chat_rmd_linear",
		"ana@acme.com|renew the domain\n\nhttps://podium.example/notifications",
	}, r.slack.sent)
}

func TestEveryReminderOnSlackLeavesOutThoseSaidInASlackThread(t *testing.T) {
	r := newRig(t)
	r.store.prefs["ana@acme.com"] = store.ReminderPrefs{SlackDM: true}
	rem := r.inChat("rmd_slack", r.now)
	rem.SourceKind, rem.Ref = "slack", "C1/1700000000.000100"
	r.store.add(rem)
	r.tick()
	require.Len(t, r.poster.said, 1, "said in its thread")
	assert.Empty(t, r.slack.sent, "and not sent to them again")
}

func TestPreferencesThatCannotBeReadSendOnlyWhatTheReminderAsks(t *testing.T) {
	r := newRig(t)
	r.store.prefs["ana@acme.com"] = store.ReminderPrefs{SlackDM: true}
	r.store.prefsErr = errors.New("database is down")
	r.inChat("rmd_1", r.now)
	r.tick()
	assert.Empty(t, r.slack.sent)
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_1").Status, "the reminder itself is not held up")
}

func TestAnInboxThatCannotBeWrittenIsTriedAgain(t *testing.T) {
	r := newRig(t)
	r.inChat("rmd_1", r.now)
	r.store.failNext = errors.New("connection reset")
	r.tick()
	assert.Empty(t, r.poster.said)
	assert.Equal(t, store.ReminderPending, r.store.get("rmd_1").Status)
	r.tick()
	assert.Len(t, r.poster.said, 1)
}

func TestTextSaysHowLateALateReminderIs(t *testing.T) {
	due := time.Date(2026, 12, 21, 14, 0, 0, 0, time.UTC)
	r := store.Reminder{Note: "standup", DueAt: due, Timezone: "America/Toronto"}
	assert.Equal(t, "⏰ Reminder: standup", Text(r, due.Add(4*time.Minute)))
	assert.Equal(t, "⏰ Reminder: standup\n\n(This was for Mon 21 Dec 09:00 EST, 1 hour ago.)", Text(r, due.Add(90*time.Minute)))
	assert.Contains(t, Text(r, due.Add(72*time.Hour)), "3 days ago")
	r.Timezone = "not/a zone"
	assert.Contains(t, Text(r, due.Add(time.Hour)), "14:00 UTC")
}

func TestAFollowUpIsSaidThenStartedInItsConversation(t *testing.T) {
	r := newRig(t)
	rem := r.inChat("rmd_1", r.now)
	rem.Mode = store.ReminderFollowUp
	r.store.add(rem)

	r.tick()
	require.Len(t, r.poster.said, 1)
	assert.Equal(t, "⏰ Reminder: check #42's CI\n\nFollowing up on it now.", r.poster.said[0].text)
	require.Len(t, r.followUps.runs, 1)
	assert.Equal(t, chat.FollowUp{
		ChatID: "chat_rmd_1", Login: "ana@acme.com", ReminderID: "rmd_1", Note: "check #42's CI", DueAt: r.now,
	}, r.followUps.runs[0])
	assert.Equal(t, store.ReminderFired, r.store.get("rmd_1").Status)

	r.now = r.now.Add(time.Hour)
	r.tick()
	assert.Len(t, r.followUps.runs, 1, "started once")
}

func TestAFollowUpWaitsForABusyConversationLikeANudge(t *testing.T) {
	r := newRig(t)
	rem := r.inChat("rmd_1", r.now)
	rem.Mode = store.ReminderFollowUp
	r.store.add(rem)
	r.store.setBusy("sess_rmd_1", true)
	r.tick()
	assert.Empty(t, r.followUps.runs)
	r.store.setBusy("sess_rmd_1", false)
	r.tick()
	assert.Len(t, r.followUps.runs, 1)
}

func TestAFollowUpOverItsOwnersLimitsIsSaidAndNotStarted(t *testing.T) {
	for name, tc := range map[string]struct {
		setup func(*rig)
		why   string
	}{
		"an hour's follow-ups": {func(r *rig) { r.store.followUps["ana@acme.com"] = MaxFollowUpsPerHour },
			"60 follow-ups already started in the last hour"},
		"the daily spend cap": {func(r *rig) {
			r.store.limits.PersonDailyCapUSD = 5
			r.store.spent["ana@acme.com"] = 5.5
		}, "your routines and follow-ups spent $5.50 in 24 hours"},
		"no host runtime": {func(r *rig) { r.sched.followUps = nil }, "Podium here cannot start a follow-up"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			rem := r.inChat("rmd_1", r.now)
			rem.Mode = store.ReminderFollowUp
			r.store.add(rem)
			tc.setup(r)
			r.tick()
			require.Len(t, r.poster.said, 1)
			assert.Contains(t, r.poster.said[0].text, "(Not following up: "+tc.why)
			assert.Empty(t, r.followUps.runs)
			assert.Equal(t, store.ReminderFired, r.store.get("rmd_1").Status)
		})
	}
}

func TestAFollowUpThatCannotStartIsNotTriedAgain(t *testing.T) {
	r := newRig(t)
	rem := r.inChat("rmd_1", r.now)
	rem.Mode = store.ReminderFollowUp
	r.store.add(rem)
	r.followUps.err = chat.ErrChatBusy
	r.tick()
	got := r.store.get("rmd_1")
	assert.Equal(t, store.ReminderFired, got.Status)
	assert.Contains(t, got.Failure, "its follow-up could not start")
	r.followUps.err = nil
	r.tick()
	assert.Len(t, r.poster.said, 1)
	assert.Empty(t, r.followUps.runs)
}

func TestARepeatingReminderIsSaidEachTimeAndGoesOn(t *testing.T) {
	r := newRig(t)
	r.now = time.Date(2027, 1, 2, 14, 0, 5, 0, time.UTC)
	rem := r.inChat("rmd_1", time.Date(2027, 1, 2, 14, 0, 0, 0, time.UTC))
	rem.Schedule, rem.Timezone, rem.SlackDM = "0 9 * * *", "America/Toronto", true
	r.store.add(rem)
	r.tick()
	r.tick()
	require.Len(t, r.poster.said, 1)
	got := r.store.get("rmd_1")
	assert.Equal(t, store.ReminderPending, got.Status)
	assert.Equal(t, time.Date(2027, 1, 3, 14, 0, 0, 0, time.UTC), got.DueAt)

	r.now = got.DueAt
	r.tick()
	assert.Len(t, r.poster.said, 2)
	assert.Equal(t, 2, r.store.inbox["rmd_1"])
	assert.Len(t, r.slack.sent, 2, "a direct message each time")
	assert.Empty(t, r.followUps.runs, "no turn is ever started")
}

func TestARepeatingReminderMissedForDaysIsSaidOnce(t *testing.T) {
	r := newRig(t)
	due := time.Date(2027, 1, 2, 14, 0, 0, 0, time.UTC)
	rem := r.inChat("rmd_1", due)
	rem.Schedule, rem.Timezone = "0 9 * * *", "America/Toronto"
	r.store.add(rem)
	r.now = due.AddDate(0, 0, 3).Add(2 * time.Hour)
	for range 4 {
		r.tick()
	}
	require.Len(t, r.poster.said, 1)
	assert.Contains(t, r.poster.said[0].text, "(This was for Tue 5 Jan 09:00 EST, 2 hours ago.)")
	assert.Equal(t, 1, r.store.inbox["rmd_1"])
	assert.Equal(t, due.AddDate(0, 0, 4), r.store.get("rmd_1").DueAt)
}

func TestARepeatingReminderInABusyConversationDoesNotPileUp(t *testing.T) {
	r := newRig(t)
	due := time.Date(2027, 1, 2, 14, 0, 0, 0, time.UTC)
	rem := r.inChat("rmd_1", due)
	rem.Schedule = "0 * * * *"
	r.store.add(rem)
	r.store.setBusy("sess_rmd_1", true)
	for i := range 12 {
		r.now = due.Add(time.Duration(i) * 15 * time.Minute)
		r.tick()
		r.tick()
	}
	assert.Empty(t, r.poster.said)
	assert.Equal(t, 3, r.store.inbox["rmd_1"], "in the inbox every hour all the same")
	r.store.setBusy("sess_rmd_1", false)
	r.tick()
	assert.Len(t, r.poster.said, 1, "and said once when it is free")
	assert.Equal(t, store.ReminderPending, r.store.get("rmd_1").Status)
}

func TestARepeatingReminderGivenUpOnGoesOnNextTime(t *testing.T) {
	r := newRig(t)
	due := time.Date(2027, 1, 1, 9, 0, 0, 0, time.UTC) // a Friday
	rem := r.inChat("rmd_1", due)
	rem.Schedule = "0 9 * * 5"
	r.store.add(rem)
	r.store.setBusy("sess_rmd_1", true)
	r.now = due.Add(MaxWait)
	r.tick()
	got := r.store.get("rmd_1")
	assert.Equal(t, store.ReminderPending, got.Status)
	assert.Equal(t, due.AddDate(0, 0, 7), got.DueAt)
	assert.Equal(t, "its conversation was busy for a day", got.Failure)
}
