package store

// Reminders (0061): something a person asked to be told, at one moment or again and again (0063). The scheduler
// that delivers them is internal/agent/reminders; this file stores what it decides.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/podium-ade/podium/internal/agent/schedule"
	db "github.com/podium-ade/podium/internal/agent/store/db"
	"github.com/podium-ade/podium/internal/ids"
)

// ErrInvalidReminder is a reminder the store will not write. The message says why; a handler
// maps it to InvalidArgument and a tool says it back to the assistant.
var ErrInvalidReminder = errors.New("invalid reminder")

// What a reminder does when it comes due.
const (
	// ReminderNudge says the note: a line in the conversation, an item in the inbox.
	ReminderNudge = "nudge"
	// ReminderFollowUp starts the assistant on the note in the conversation it was set in.
	ReminderFollowUp = "followup"
)

// Reminder statuses. Pending is the only one that is not final, and the only one a snooze
// cannot be made from besides fired.
const (
	ReminderPending   = "pending"
	ReminderFired     = "fired"
	ReminderCancelled = "cancelled"
	ReminderFailed    = "failed"
)

// Limits on reminders. A nudge costs nothing to fire, so what is bounded is what a person can
// leave waiting and how far ahead.
const (
	MaxReminderNoteRunes = 2000
	// MaxPendingReminders is how many reminders one person may have waiting at once.
	MaxPendingReminders = 50
	// MaxReminderAhead is how far ahead a reminder may be set.
	MaxReminderAhead = 366 * 24 * time.Hour
	// MinReminderInterval is the shortest gap a repeating reminder may leave. It is a line in a
	// conversation every time, and more often than this is noise.
	MinReminderInterval = 15 * time.Minute
	// reminderPastSlack is how far in the past a time may be and still be read as "now": the
	// moment somebody asked for has usually just gone by the time the tool is called.
	reminderPastSlack = 5 * time.Minute
)

// Reminder is one thing a person asked to be told.
type Reminder struct {
	ID         string
	OwnerLogin string
	Note       string
	Mode       string
	// DueAt is when it fires, or for one that repeats, when it fires next.
	DueAt    time.Time
	Timezone string
	// Schedule is the cron expression it repeats on, read in Timezone; empty is once.
	Schedule string
	// ChatID, SourceKind and Ref are the conversation the reminder was set in, and how to post
	// into it; all empty for one set on the Reminders page.
	ChatID     string
	SourceKind string
	Ref        string
	// SlackDM sends the reminder as a Slack direct message too.
	SlackDM bool
	Status  string
	// Failure is why it was given up on, or for one that repeats, why its last time was not said.
	Failure string
	// FiredAt is when it fired, or for one that repeats, when it last did.
	FiredAt *time.Time
	// TurnID is the turn a follow-up started.
	TurnID    string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// InConversation reports whether the reminder was set in a conversation, and so is posted into
// it.
func (r Reminder) InConversation() bool { return r.ChatID != "" }

// Repeats reports whether the reminder fires again and again.
func (r Reminder) Repeats() bool { return r.Schedule != "" }

// ReminderDraft is what a new reminder says.
type ReminderDraft struct {
	Note string
	// Mode is ReminderNudge or ReminderFollowUp; empty is a nudge.
	Mode     string
	DueAt    time.Time
	Timezone string
	// Schedule makes it repeat, first at the schedule's next time; DueAt is then not read.
	Schedule string
	// ChatID, SourceKind and Ref name the conversation, or are all empty.
	ChatID     string
	SourceKind string
	Ref        string
	SlackDM    bool
}

// CreateReminder writes a reminder owner set, checked against the limits as of now.
func (s *Store) CreateReminder(ctx context.Context, owner string, d ReminderDraft, now time.Time) (Reminder, error) {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return Reminder{}, fmt.Errorf("%w: a reminder needs somebody to remind", ErrInvalidReminder)
	}
	d.Note = strings.TrimSpace(d.Note)
	if d.Mode == "" {
		d.Mode = ReminderNudge
	}
	var err error
	if d.Schedule = strings.TrimSpace(d.Schedule); d.Schedule != "" {
		if d.Schedule, d.DueAt, err = checkReminderSchedule(d.Schedule, d.Timezone, now); err != nil {
			return Reminder{}, err
		}
	}
	tz, err := checkReminderTime(d.DueAt, d.Timezone, now)
	if err != nil {
		return Reminder{}, err
	}
	switch {
	case d.Schedule != "" && d.Mode == ReminderFollowUp:
		return Reminder{}, errRepeatingFollowUp
	case d.Note == "":
		return Reminder{}, fmt.Errorf("%w: say what to remind them of", ErrInvalidReminder)
	case utf8.RuneCountInString(d.Note) > MaxReminderNoteRunes:
		return Reminder{}, fmt.Errorf("%w: the note is longer than %d characters", ErrInvalidReminder, MaxReminderNoteRunes)
	case d.Mode != ReminderNudge && d.Mode != ReminderFollowUp:
		return Reminder{}, fmt.Errorf("%w: mode is %q or %q", ErrInvalidReminder, ReminderNudge, ReminderFollowUp)
	case (d.ChatID == "") != (d.SourceKind == "" && d.Ref == ""), d.ChatID != "" && (d.SourceKind == "" || d.Ref == ""):
		return Reminder{}, fmt.Errorf("%w: a conversation needs its chat, its source and its ref", ErrInvalidReminder)
	case d.Mode == ReminderFollowUp && d.ChatID == "":
		return Reminder{}, fmt.Errorf("%w: a follow-up runs in a conversation, and this reminder has none", ErrInvalidReminder)
	}
	pending, err := s.q.CountPendingReminders(ctx, owner)
	if err != nil {
		return Reminder{}, fmt.Errorf("count the reminders of %s: %w", owner, err)
	}
	if pending >= MaxPendingReminders {
		return Reminder{}, fmt.Errorf("%w: %d reminders are waiting already, the most one person may have; cancel one first",
			ErrInvalidReminder, MaxPendingReminders)
	}
	var chatID *string
	if d.ChatID != "" {
		chatID = &d.ChatID
	}
	row, err := s.q.CreateReminder(ctx, db.CreateReminderParams{
		ID: ids.New("rmd"), OwnerLogin: owner, Note: d.Note, Mode: d.Mode, DueAt: d.DueAt.UTC(),
		Timezone: tz, ChatID: chatID, SourceKind: d.SourceKind, Ref: d.Ref, SlackDm: d.SlackDM, Schedule: d.Schedule,
	})
	if err != nil {
		return Reminder{}, fmt.Errorf("create a reminder for %s: %w", owner, err)
	}
	return reminderFromRow(row), nil
}

// errRepeatingFollowUp is a follow-up asked to repeat: a turn every time, which is a routine.
var errRepeatingFollowUp = fmt.Errorf("%w: a reminder that repeats is only said; work to do again and again is a routine", ErrInvalidReminder)

// checkReminderSchedule reads what a reminder repeats on, and returns it with its first time.
func checkReminderSchedule(expr, tz string, now time.Time) (string, time.Time, error) {
	s, err := schedule.Parse(expr, tz)
	if err == nil {
		err = s.CheckFloor(MinReminderInterval, now)
	}
	if err != nil {
		return "", time.Time{}, fmt.Errorf("%w: %s", ErrInvalidReminder, strings.TrimPrefix(err.Error(), schedule.ErrInvalid.Error()+": "))
	}
	return s.Expr, s.Next(now), nil
}

// checkReminderTime checks a reminder's time against now, and its timezone, which it returns
// with UTC for empty.
func checkReminderTime(due time.Time, tz string, now time.Time) (string, error) {
	tz = strings.TrimSpace(tz)
	if tz == "" {
		tz = "UTC"
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return "", fmt.Errorf("%w: %q is not an IANA timezone", ErrInvalidReminder, tz)
	}
	switch {
	case due.IsZero():
		return "", fmt.Errorf("%w: a reminder needs a time", ErrInvalidReminder)
	case due.Before(now.Add(-reminderPastSlack)):
		return "", fmt.Errorf("%w: %s has already gone by", ErrInvalidReminder, due.UTC().Format(time.RFC3339))
	case due.After(now.Add(MaxReminderAhead)):
		return "", fmt.Errorf("%w: a reminder may be set at most a year ahead", ErrInvalidReminder)
	}
	return tz, nil
}

// GetReminder reads one reminder.
func (s *Store) GetReminder(ctx context.Context, id string) (Reminder, error) {
	row, err := s.q.GetReminder(ctx, id)
	if noRows(err) {
		return Reminder{}, fmt.Errorf("%w: reminder %s", ErrNotFound, id)
	}
	if err != nil {
		return Reminder{}, fmt.Errorf("read reminder %s: %w", id, err)
	}
	return reminderFromRow(row), nil
}

// ReminderFilter narrows ListReminders.
type ReminderFilter struct {
	// IncludeDone adds those that fired, failed or were cancelled, after those still to come.
	IncludeDone bool
	// ChatID keeps only those set in one conversation; empty is every one.
	ChatID string
	Limit  int
}

// ListReminders is owner's reminders: those still to come, soonest first, then, with
// IncludeDone, those that are over, latest first.
func (s *Store) ListReminders(ctx context.Context, owner string, f ReminderFilter) ([]Reminder, error) {
	rows, err := s.q.ListReminders(ctx, db.ListRemindersParams{
		OwnerLogin: owner, IncludeDone: f.IncludeDone, ChatID: f.ChatID, PageLimit: int32(clampLimit(f.Limit)),
	})
	if err != nil {
		return nil, fmt.Errorf("list the reminders of %s: %w", owner, err)
	}
	out := make([]Reminder, 0, len(rows))
	for _, r := range rows {
		out = append(out, reminderFromRow(r))
	}
	return out, nil
}

// CancelReminder cancels one of owner's reminders that has yet to fire. ErrNotFound is one
// that is not theirs, or is not waiting any more.
func (s *Store) CancelReminder(ctx context.Context, owner, id string) (Reminder, error) {
	row, err := s.q.CancelReminder(ctx, db.CancelReminderParams{ID: id, OwnerLogin: owner})
	if noRows(err) {
		return Reminder{}, fmt.Errorf("%w: no reminder %s of %s waiting to fire", ErrNotFound, id, owner)
	}
	if err != nil {
		return Reminder{}, fmt.Errorf("cancel reminder %s: %w", id, err)
	}
	return reminderFromRow(row), nil
}

// ReminderMove is where a reminder is moved to.
type ReminderMove struct {
	// DueAt is the new time. For one that repeats it is the next time alone: it goes on
	// repeating as it did after that.
	DueAt    time.Time
	Timezone string
	// Schedule changes what it repeats on, and DueAt is then the schedule's next time; empty
	// makes it fire once, at DueAt. Nil leaves it repeating, or not, as it was.
	Schedule *string
}

// RescheduleReminder moves one of owner's reminders: one still waiting, or one that fired, which
// is a snooze and arms it again. Its last firing leaves the inbox, so the next one is news.
// ErrNotFound is one that is not theirs, or was cancelled or failed.
func (s *Store) RescheduleReminder(ctx context.Context, owner, id string, m ReminderMove, now time.Time) (Reminder, error) {
	if m.Schedule != nil && strings.TrimSpace(*m.Schedule) != "" {
		expr, due, err := checkReminderSchedule(*m.Schedule, m.Timezone, now)
		if err != nil {
			return Reminder{}, err
		}
		m.Schedule, m.DueAt = &expr, due
		if old, err := s.GetReminder(ctx, id); err == nil && old.OwnerLogin == owner && old.Mode == ReminderFollowUp {
			return Reminder{}, errRepeatingFollowUp
		}
	}
	tz, err := checkReminderTime(m.DueAt, m.Timezone, now)
	if err != nil {
		return Reminder{}, err
	}
	row, err := s.q.RescheduleReminder(ctx, db.RescheduleReminderParams{
		ID: id, OwnerLogin: owner, DueAt: m.DueAt.UTC(), Timezone: tz, Schedule: m.Schedule,
	})
	if noRows(err) {
		return Reminder{}, fmt.Errorf("%w: no reminder %s of %s to move", ErrNotFound, id, owner)
	}
	if err != nil {
		return Reminder{}, fmt.Errorf("move reminder %s: %w", id, err)
	}
	if err := s.q.ForgetReminderNotice(ctx, id); err != nil {
		return Reminder{}, fmt.Errorf("clear reminder %s from the inbox: %w", id, err)
	}
	return reminderFromRow(row), nil
}

// ClaimDueReminders takes up to limit reminders whose time has come, each for one delivery
// that holds it until now+lease. A reminder whose claim ran out, because the conductor making
// its delivery died, is taken again.
func (s *Store) ClaimDueReminders(ctx context.Context, now time.Time, lease time.Duration, limit int) ([]Reminder, error) {
	rows, err := s.q.ClaimDueReminders(ctx, db.ClaimDueRemindersParams{
		Now: now.UTC(), ClaimedUntil: now.Add(lease).UTC(), PageLimit: int32(clampLimit(limit)),
	})
	if err != nil {
		return nil, fmt.Errorf("claim the reminders due: %w", err)
	}
	out := make([]Reminder, 0, len(rows))
	for _, r := range rows {
		out = append(out, reminderFromRow(r))
	}
	return out, nil
}

// FinishReminder settles a claimed reminder as fired, or as failed with why.
func (s *Store) FinishReminder(ctx context.Context, id, status, failure string) error {
	if status != ReminderFired && status != ReminderFailed {
		return fmt.Errorf("%w: a reminder finishes fired or failed, not %q", ErrInvalidReminder, status)
	}
	if err := s.q.FinishReminder(ctx, db.FinishReminderParams{ID: id, Status: status, Failure: failure}); err != nil {
		return fmt.Errorf("settle reminder %s: %w", id, err)
	}
	return nil
}

// RepeatReminder moves r, a repeating reminder being delivered, on from the time it came due to
// next: said, or passed over, with why if that is worth telling its owner.
func (s *Store) RepeatReminder(ctx context.Context, r Reminder, next time.Time, said bool, failure string) error {
	if err := s.q.RepeatReminder(ctx, db.RepeatReminderParams{
		ID: r.ID, WasDue: r.DueAt.UTC(), NextDue: next.UTC(), Said: said, Failure: failure,
	}); err != nil {
		return fmt.Errorf("move reminder %s on to its next time: %w", r.ID, err)
	}
	return nil
}

// ReleaseReminder gives a claimed reminder back, for a later tick to deliver.
func (s *Store) ReleaseReminder(ctx context.Context, id string) error {
	if err := s.q.ReleaseReminder(ctx, id); err != nil {
		return fmt.Errorf("release reminder %s: %w", id, err)
	}
	return nil
}

// NotifyReminder puts a reminder that came due in its owner's inbox, once for each time it comes
// due however often that is delivered, and in place of the time before. It reports whether this call put it there.
func (s *Store) NotifyReminder(ctx context.Context, r Reminder) (bool, error) {
	var chatID *string
	if r.ChatID != "" {
		chatID = &r.ChatID
	}
	n, err := s.q.NotifyReminder(ctx, db.NotifyReminderParams{
		Login: r.OwnerLogin, ChatID: chatID, ReminderID: r.ID, DueAt: r.DueAt.UTC(), Detail: r.Note,
	})
	if err != nil {
		return false, fmt.Errorf("put reminder %s in the inbox of %s: %w", r.ID, r.OwnerLogin, err)
	}
	return n > 0, nil
}

// LinkReminderTurn records the turn a follow-up started, which its spend is counted by.
func (s *Store) LinkReminderTurn(ctx context.Context, id, turnID string) error {
	if err := s.q.LinkReminderTurn(ctx, db.LinkReminderTurnParams{ID: id, TurnID: turnID}); err != nil {
		return fmt.Errorf("link reminder %s to turn %s: %w", id, turnID, err)
	}
	return nil
}

// CountFollowUpsSince is how many of owner's follow-ups fired since a moment.
func (s *Store) CountFollowUpsSince(ctx context.Context, owner string, since time.Time) (int, error) {
	n, err := s.q.CountFollowUpsSince(ctx, db.CountFollowUpsSinceParams{OwnerLogin: owner, Since: since.UTC()})
	if err != nil {
		return 0, fmt.Errorf("count the follow-ups of %s: %w", owner, err)
	}
	return int(n), nil
}

func reminderFromRow(r db.Reminder) Reminder {
	return Reminder{
		ID: r.ID, OwnerLogin: r.OwnerLogin, Note: r.Note, Mode: r.Mode, DueAt: r.DueAt.UTC(), Schedule: r.Schedule,
		Timezone: r.Timezone, ChatID: deref(r.ChatID), SourceKind: r.SourceKind, Ref: r.Ref,
		SlackDM: r.SlackDm, Status: r.Status, Failure: r.Failure, FiredAt: utcPtr(r.FiredAt), TurnID: deref(r.TurnID),
		CreatedAt: r.CreatedAt.UTC(), UpdatedAt: r.UpdatedAt.UTC(),
	}
}

// ReminderPrefs is how one person wants to be told of their reminders, beyond the inbox and
// the conversation each was set in.
type ReminderPrefs struct {
	// SlackDM sends every reminder of theirs as a Slack direct message too, but those set in a
	// Slack thread, which are said there.
	SlackDM bool
}

// DirectMessage is whether r goes to its owner as a Slack direct message, with their prefs:
// asked for on the reminder itself, or for all of theirs. One set in a Slack thread is said in
// Slack already; only asking on the reminder sends it twice.
func (p ReminderPrefs) DirectMessage(r Reminder) bool {
	return r.SlackDM || (p.SlackDM && r.SourceKind != "slack")
}

// GetReminderPrefs is how login wants to be told of their reminders; the default for one who
// never said.
func (s *Store) GetReminderPrefs(ctx context.Context, login string) (ReminderPrefs, error) {
	row, err := s.q.GetReminderPrefs(ctx, login)
	if noRows(err) {
		return ReminderPrefs{}, nil
	}
	if err != nil {
		return ReminderPrefs{}, fmt.Errorf("read the reminder preferences of %s: %w", login, err)
	}
	return ReminderPrefs{SlackDM: row.SlackDm}, nil
}

// SetReminderPrefs records how login wants to be told of their reminders.
func (s *Store) SetReminderPrefs(ctx context.Context, login string, p ReminderPrefs) (ReminderPrefs, error) {
	row, err := s.q.SetReminderPrefs(ctx, db.SetReminderPrefsParams{Login: login, SlackDm: p.SlackDM})
	if err != nil {
		return ReminderPrefs{}, fmt.Errorf("record the reminder preferences of %s: %w", login, err)
	}
	return ReminderPrefs{SlackDM: row.SlackDm}, nil
}
