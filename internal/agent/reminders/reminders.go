// Package reminders is the conductor's scheduler for reminders (docs/agent.md, "Reminders"):
// something a person asked to be told, at one moment or on a schedule. The leading conductor ticks; each
// reminder that has come due is put in its owner's inbox, sent to them on Slack when they asked
// for that (on the reminder, or for all of theirs), and said in the conversation it was set in
// once that conversation is free.
package reminders

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/agent/chat"
	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/schedule"
	"github.com/podium-ade/podium/internal/agent/store"
)

const (
	// DefaultTick is how often the leading conductor looks for reminders that have come due.
	// A reminder fires within a tick of its time.
	DefaultTick = 15 * time.Second
	// dueBatch bounds how many reminders one tick delivers.
	dueBatch = 50
	// claimLease is how long one delivery holds a reminder. A conductor that dies mid-delivery
	// leaves it to be taken again once this passes.
	claimLease = 2 * time.Minute
	// MaxWait is how long a reminder waits for its conversation to be free before it is given
	// up on. It is in its owner's inbox from the moment it came due either way.
	MaxWait = 24 * time.Hour
	// lateAfter is how late a reminder may be said before it says how late it is.
	lateAfter = 5 * time.Minute
	// MaxFollowUpsPerHour is how many follow-ups one person's reminders may start in an hour,
	// as a routine may run at most 60 times in one.
	MaxFollowUpsPerHour = 60
)

// Store is what the scheduler needs of the conductor's database.
type Store interface {
	ClaimDueReminders(ctx context.Context, now time.Time, lease time.Duration, limit int) ([]store.Reminder, error)
	FinishReminder(ctx context.Context, id, status, failure string) error
	RepeatReminder(ctx context.Context, r store.Reminder, next time.Time, said bool, failure string) error
	ReleaseReminder(ctx context.Context, id string) error
	NotifyReminder(ctx context.Context, r store.Reminder) (bool, error)
	GetReminderPrefs(ctx context.Context, login string) (store.ReminderPrefs, error)
	GetChat(ctx context.Context, id string) (store.Chat, error)
	GetSessionByKey(ctx context.Context, sourceKey string) (store.Session, error)
	SessionBusy(ctx context.Context, sessionID string) (bool, error)
	CountFollowUpsSince(ctx context.Context, owner string, since time.Time) (int, error)
	PersonRoutineSpendSince(ctx context.Context, owner string, since time.Time) (float64, error)
	GetRoutineLimits(ctx context.Context) (store.RoutineLimits, error)
}

// Poster says a reminder in its conversation. The conductor implements it.
type Poster interface {
	PostReminder(ctx context.Context, kind, ref, text string) error
}

// FollowUpRunner starts a reminder's follow-up in its conversation. The web chat implements it.
type FollowUpRunner interface {
	RunFollowUp(ctx context.Context, f chat.FollowUp) error
}

// Scheduler delivers reminders that have come due.
type Scheduler struct {
	store     Store
	poster    Poster
	followUps FollowUpRunner
	slack     conductor.Notifier
	publicURL string
	logger    *slog.Logger
	tick      time.Duration
	now       func() time.Time
}

// Options configures a Scheduler.
type Options struct {
	Store  Store
	Poster Poster
	// FollowUps starts a follow-up. Nil, on a conductor with no host runtime, says a follow-up
	// reminder as a nudge, saying why it did not follow up.
	FollowUps FollowUpRunner
	// Slack sends a reminder as a direct message, for one whose owner asked for that. Nil, or
	// Slack not connected when it fires, leaves it in the inbox alone.
	Slack conductor.Notifier
	// PublicURL is where Podium's web UI is, for the link a direct message carries.
	PublicURL string
	Logger    *slog.Logger
	// Tick is how often to look; zero is DefaultTick.
	Tick time.Duration
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// New makes a Scheduler.
func New(o Options) (*Scheduler, error) {
	if o.Store == nil || o.Poster == nil {
		return nil, errors.New("reminders: a store and a poster are required")
	}
	s := &Scheduler{
		store: o.Store, poster: o.Poster, followUps: o.FollowUps, slack: o.Slack,
		publicURL: strings.TrimSuffix(o.PublicURL, "/"),
		logger:    o.Logger, tick: o.Tick, now: o.Now,
	}
	if s.logger == nil {
		s.logger = slog.Default()
	}
	if s.tick <= 0 {
		s.tick = DefaultTick
	}
	if s.now == nil {
		s.now = time.Now
	}
	return s, nil
}

// Run ticks until ctx is done. Only the leading conductor runs it.
func (s *Scheduler) Run(ctx context.Context) error {
	t := time.NewTicker(s.tick)
	defer t.Stop()
	for {
		s.Tick(ctx)
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
		}
	}
}

// Tick delivers every reminder that has come due and is not being delivered already.
func (s *Scheduler) Tick(ctx context.Context) {
	now := s.now().UTC()
	due, err := s.store.ClaimDueReminders(ctx, now, claimLease, dueBatch)
	if err != nil {
		s.logger.WarnContext(ctx, "reading the reminders that are due failed", "error", err)
		return
	}
	for _, r := range due {
		s.deliver(ctx, r, now)
	}
}

// deliver puts one reminder in its owner's inbox, sends the direct message they asked for, and
// says it in its conversation, if it has one and the conversation is free. A conversation that
// is busy, or whose source is not connected, keeps it for a later tick, until MaxWait.
//
// The inbox item is written once however often this runs for the reminder, and the direct
// message goes only with the write that put it there, so a delivery made again after a busy
// conversation, or after a conductor died, tells nobody twice.
func (s *Scheduler) deliver(ctx context.Context, r store.Reminder, now time.Time) {
	log := s.logger.With("reminder_id", r.ID, "owner", r.OwnerLogin)
	if r.Repeats() && s.skipMissed(ctx, r, now) {
		return
	}
	put, err := s.store.NotifyReminder(ctx, r)
	if err != nil {
		log.WarnContext(ctx, "putting a reminder in the inbox failed; trying again next tick", "error", err)
		s.release(ctx, r)
		return
	}
	dm := put && s.wantsDirectMessage(ctx, r, log)
	if dm {
		s.directMessage(ctx, r, log)
	}
	if !r.InConversation() {
		s.settle(ctx, r, now, store.ReminderFired, "")
		log.InfoContext(ctx, "reminded a person", "slack_dm", dm)
		return
	}

	conv, err := s.store.GetChat(ctx, r.ChatID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && conv.DeletedAt != nil) {
		s.finish(ctx, r, store.ReminderFailed, "its conversation was deleted")
		return
	}
	if err != nil {
		log.WarnContext(ctx, "reading a reminder's conversation failed; trying again next tick", "error", err)
		s.release(ctx, r)
		return
	}
	busy, err := s.busy(ctx, conv)
	if err != nil {
		log.WarnContext(ctx, "asking whether a reminder's conversation is busy failed; trying again next tick", "error", err)
		s.wait(ctx, r, now, "its conversation could not be read")
		return
	}
	if busy {
		s.wait(ctx, r, now, "its conversation was busy")
		return
	}
	followUp, why := false, ""
	if r.Mode == store.ReminderFollowUp {
		if why = s.followUpBlocked(ctx, r, now); why == "" {
			followUp = true
		}
	}
	if err := s.poster.PostReminder(ctx, r.SourceKind, r.Ref, followUpText(Text(r, now), r.Mode, followUp, why)); err != nil {
		log.WarnContext(ctx, "saying a reminder in its conversation failed; trying again next tick", "error", err)
		s.wait(ctx, r, now, "it could not be said in its conversation: "+err.Error())
		return
	}
	if !followUp {
		s.settle(ctx, r, now, store.ReminderFired, "")
		log.InfoContext(ctx, "reminded a person in their conversation", "chat_id", r.ChatID, "source", r.SourceKind)
		return
	}
	// Said: the follow-up starts after it, so the line comes before the answer. It is started
	// once whatever happens: a follow-up that could not start is not tried again, as a line
	// already said is not said again.
	err = s.followUps.RunFollowUp(ctx, chat.FollowUp{
		ChatID: r.ChatID, Login: r.OwnerLogin, ReminderID: r.ID, Note: r.Note, DueAt: r.DueAt,
	})
	if err != nil {
		log.WarnContext(ctx, "starting a reminder's follow-up failed", "chat_id", r.ChatID, "error", err)
		s.finish(ctx, r, store.ReminderFired, "it was said, and its follow-up could not start: "+err.Error())
		return
	}
	s.finish(ctx, r, store.ReminderFired, "")
	log.InfoContext(ctx, "started a reminder's follow-up", "chat_id", r.ChatID, "source", r.SourceKind)
}

// followUpBlocked is why a follow-up reminder is said without following up, or "": nothing
// here can start one, or its owner's follow-ups or routines are at their limits.
func (s *Scheduler) followUpBlocked(ctx context.Context, r store.Reminder, now time.Time) string {
	if s.followUps == nil {
		return "Podium here cannot start a follow-up"
	}
	if n, err := s.store.CountFollowUpsSince(ctx, r.OwnerLogin, now.Add(-time.Hour)); err == nil && n >= MaxFollowUpsPerHour {
		return fmt.Sprintf("%d follow-ups already started in the last hour, the most one person's may", n)
	}
	limits, err := s.store.GetRoutineLimits(ctx)
	if err != nil || limits.PersonDailyCapUSD <= 0 {
		return ""
	}
	if spent, err := s.store.PersonRoutineSpendSince(ctx, r.OwnerLogin, now.Add(-24*time.Hour)); err == nil && spent >= limits.PersonDailyCapUSD {
		return fmt.Sprintf("your routines and follow-ups spent $%.2f in 24 hours, the most one person's may", spent)
	}
	return ""
}

// followUpText is what a follow-up reminder says: that it is following up, or why it is not.
func followUpText(text, mode string, followUp bool, why string) string {
	switch {
	case mode != store.ReminderFollowUp:
		return text
	case followUp:
		return text + "\n\nFollowing up on it now."
	default:
		return text + "\n\n(Not following up: " + why + ".)"
	}
}

// busy is whether the chat's conversation has a turn running or waiting. A mirrored chat's
// turns are its conversation's. One that has never had a session is not busy.
func (s *Scheduler) busy(ctx context.Context, conv store.Chat) (bool, error) {
	key := conv.SourceKey
	if key == "" {
		key = store.ChatSourceKey(conv.ID)
	}
	sess, err := s.store.GetSessionByKey(ctx, key)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return s.store.SessionBusy(ctx, sess.ID)
}

// wait gives a reminder back for a later tick, or, once it has waited MaxWait past its time,
// gives up on saying it: it is in the owner's inbox already.
func (s *Scheduler) wait(ctx context.Context, r store.Reminder, now time.Time, why string) {
	if now.Sub(r.DueAt) >= MaxWait {
		s.settle(ctx, r, now, store.ReminderFailed, why+" for a day")
		return
	}
	s.release(ctx, r)
}

func (s *Scheduler) release(ctx context.Context, r store.Reminder) {
	if err := s.store.ReleaseReminder(ctx, r.ID); err != nil {
		// Its claim runs out on its own; the reminder is taken again then.
		s.logger.WarnContext(ctx, "giving a reminder back failed", "reminder_id", r.ID, "error", err)
	}
}

// skipMissed moves a repeating reminder past the times that went by unsaid, a conductor down or a
// conversation busy, to the last of them, which the next tick delivers: a person back after a week
// is told once. It reports whether there were any.
func (s *Scheduler) skipMissed(ctx context.Context, r store.Reminder, now time.Time) bool {
	sched, err := schedule.Parse(r.Schedule, r.Timezone)
	if err != nil {
		s.finish(ctx, r, store.ReminderFailed, "its schedule could not be read")
		return true
	}
	latest := sched.Latest(r.DueAt, now)
	if latest.IsZero() {
		return false
	}
	s.repeat(ctx, r, latest, false, "")
	return true
}

// settle is what became of a reminder this time: one that repeats goes on to its next time
// whatever that was, and any other is over.
func (s *Scheduler) settle(ctx context.Context, r store.Reminder, now time.Time, status, failure string) {
	if r.Repeats() {
		if sched, err := schedule.Parse(r.Schedule, r.Timezone); err == nil {
			if next := sched.Next(now); !next.IsZero() {
				s.repeat(ctx, r, next, status == store.ReminderFired, failure)
				return
			}
		}
	}
	s.finish(ctx, r, status, failure)
}

func (s *Scheduler) repeat(ctx context.Context, r store.Reminder, next time.Time, said bool, failure string) {
	if err := s.store.RepeatReminder(ctx, r, next, said, failure); err != nil {
		// Its claim runs out on its own and this time is delivered again.
		s.logger.WarnContext(ctx, "moving a repeating reminder on failed", "reminder_id", r.ID, "error", err)
	}
}

func (s *Scheduler) finish(ctx context.Context, r store.Reminder, status, failure string) {
	if err := s.store.FinishReminder(ctx, r.ID, status, failure); err != nil {
		// Its claim runs out on its own and it is delivered again; the inbox item is not
		// written twice.
		s.logger.WarnContext(ctx, "settling a reminder failed", "reminder_id", r.ID, "status", status, "error", err)
		return
	}
	if status == store.ReminderFailed {
		s.logger.InfoContext(ctx, "gave up on saying a reminder in its conversation",
			"reminder_id", r.ID, "why", failure)
	}
}

// wantsDirectMessage is whether r goes to its owner on Slack too: asked for on it, or for all
// of theirs. Preferences that cannot be read send none but those asked for on the reminder.
func (s *Scheduler) wantsDirectMessage(ctx context.Context, r store.Reminder, log *slog.Logger) bool {
	if r.SlackDM {
		return true
	}
	prefs, err := s.store.GetReminderPrefs(ctx, r.OwnerLogin)
	if err != nil {
		log.WarnContext(ctx, "reading a person's reminder preferences failed; no Slack message", "error", err)
		return false
	}
	return prefs.DirectMessage(r)
}

// directMessage sends the reminder to its owner on Slack. A failure leaves it in the inbox
// alone; it is not tried again.
func (s *Scheduler) directMessage(ctx context.Context, r store.Reminder, log *slog.Logger) {
	if s.slack == nil {
		log.InfoContext(ctx, "a reminder asked for a Slack message and this conductor has no Slack; it is in the inbox")
		return
	}
	body := r.Note
	if s.publicURL != "" {
		if r.ChatID != "" {
			body += "\n\n" + s.publicURL + "/agent/chat/" + r.ChatID
		} else {
			body += "\n\n" + s.publicURL + "/notifications"
		}
	}
	if err := s.slack.Notify(ctx, r.OwnerLogin, "Reminder", body); err != nil {
		log.WarnContext(ctx, "sending a reminder on Slack failed; it is in the inbox", "error", err)
	}
}

// Text is what a reminder says in its conversation at now: its note, and when it was for if it
// is being said late.
func Text(r store.Reminder, now time.Time) string {
	text := "⏰ Reminder: " + r.Note
	if late := now.Sub(r.DueAt); late >= lateAfter {
		loc, err := time.LoadLocation(r.Timezone)
		if err != nil {
			loc = time.UTC
		}
		text += fmt.Sprintf("\n\n(This was for %s, %s ago.)", r.DueAt.In(loc).Format("Mon 2 Jan 15:04 MST"), ago(late))
	}
	return text
}

// ago says a duration the way a person would, to the largest whole unit.
func ago(d time.Duration) string {
	unit := func(n int, one string) string {
		if n == 1 {
			return "1 " + one
		}
		return fmt.Sprintf("%d %ss", n, one)
	}
	switch {
	case d >= 48*time.Hour:
		return unit(int(d/(24*time.Hour)), "day")
	case d >= time.Hour:
		return unit(int(d/time.Hour), "hour")
	default:
		return unit(max(1, int(d/time.Minute)), "minute")
	}
}
