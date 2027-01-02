package conductor

// The assistant's reminder tools (docs/agent.md, "Reminders"): create_reminder,
// list_reminders, cancel_reminder and reschedule_reminder. A reminder is set for the person a
// turn answers, in the conversation the turn is in, and it is theirs alone. The chat host
// offers these tools on its podium server; the runtime's own server (agent/runtime/src/mcp.ts)
// offers them in the same words and calls the turn surface.

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/agent/schedule"
	"github.com/podium-ade/podium/internal/agent/store"
)

// ErrInvalidReminderCall is a reminder tool called with arguments that cannot be used. The
// message says which, for the model to fix or to tell the person.
var ErrInvalidReminderCall = errors.New("reminder: invalid arguments")

// ErrNoReminderHere is a reminder tool called from a turn that may not set one: nobody in
// Podium is behind it, or its conversation is not one a reminder can be said in.
var ErrNoReminderHere = errors.New("a reminder can only be set here for somebody who has signed in to Podium; " +
	"tell them they can set one on the Reminders page instead")

// ReminderSources are the conversations a reminder can be set in and said in.
var reminderSources = map[string]bool{SourceChat: true, SourceSlack: true, SourceLinear: true}

// ReminderRequest is what a reminder tool asks for. Which fields count depends on the tool.
type ReminderRequest struct {
	ID       string
	Note     string
	At       string
	In       string
	Timezone string
	FollowUp bool
	// Schedule is the cron expression it repeats on: one of At, In and Schedule.
	Schedule string
}

// CreateReminderTool is create_reminder as an MCP tool.
var CreateReminderTool = chatTool{
	Name: "create_reminder",
	Description: "Set a reminder for the person you are talking to: something they asked to be TOLD, " +
		"once (\"remind me tomorrow at 9 to…\", \"ping me in an hour about…\") or again and again (\"remind me every " +
		"day at 9 to check PRs\"). Each time it is said in this conversation and put in their Podium inbox. Give the " +
		"time as `in` (\"90m\", \"2h\", \"3d\", \"1w\"), as `at` with `timezone`, or, for one that repeats, as " +
		"`schedule` with `timezone`; ask their timezone when the time of day matters and you do not know it. Set " +
		"follow_up when they want you to DO something then (\"check whether CI passed and tell me\"): you are " +
		"started again in this conversation with the note as your instruction. One that repeats is only " +
		"said: work for you to do again and again is a routine. The tool answers with the time it is set for; say it back to them.",
	InputSchema: map[string]any{
		"type": "object",
		"properties": map[string]any{
			"note": map[string]any{"type": "string", "description": "What to remind them of, in their words. For a " +
				"follow-up, the whole instruction for what to do then: you will not have this turn's context."},
			"in": map[string]any{"type": "string", "description": "How long from now, e.g. \"45m\", \"2h\", \"1h30m\", " +
				"\"3d\", \"1w\". Give one of in, at and schedule."},
			"schedule": map[string]any{"type": "string", "description": "What it repeats on: five-field cron in " +
				"timezone, e.g. \"0 9 * * *\" every day at 9, \"0 9 * * 1-5\" weekdays, \"30 16 * * 5\" Fridays at " +
				"16:30. At most every 15 minutes."},
			"at": map[string]any{"type": "string", "description": "When, as a local date and time in timezone, " +
				"\"2026-12-22T09:00\", or with an offset, \"2026-12-22T09:00:00-05:00\"."},
			"timezone": map[string]any{"type": "string", "description": "IANA timezone `at` and `schedule` are read in and the " +
				"time is said back in, e.g. \"America/Toronto\". Empty is UTC."},
			"follow_up": map[string]any{"type": "boolean", "description": "Start you again then, to act on the " +
				"note, instead of only saying it. Not available in a Slack thread."},
		},
		"required":             []string{"note"},
		"additionalProperties": false,
	},
}

// ListRemindersTool is list_reminders as an MCP tool.
var ListRemindersTool = chatTool{
	Name: "list_reminders",
	Description: "The current time, and the reminders of the person you are talking to: those waiting, and " +
		"the last few that fired. Use it before cancelling or moving one, to find its id, and when you are not " +
		"sure what today's date is.",
	InputSchema: map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
}

// CancelReminderTool is cancel_reminder as an MCP tool.
var CancelReminderTool = chatTool{
	Name: "cancel_reminder",
	Description: "Cancel one of the person's reminders that has not fired yet, or one that repeats, every time to " +
		"come. Find its id with list_reminders.",
	InputSchema: map[string]any{
		"type":                 "object",
		"properties":           map[string]any{"id": map[string]any{"type": "string", "description": "The reminder's id, rmd_…"}},
		"required":             []string{"id"},
		"additionalProperties": false,
	},
}

// RescheduleReminderTool is reschedule_reminder as an MCP tool.
var RescheduleReminderTool = chatTool{
	Name: "reschedule_reminder",
	Description: "Move one of the person's reminders to a new time: one still waiting, or one that already " +
		"fired, which snoozes it (\"remind me again in an hour\"). Find its id with list_reminders. Give the " +
		"time as in create_reminder. For one that repeats, in or at moves the next time alone and it goes on as " +
		"before; schedule changes what it repeats on.",
	InputSchema: map[string]any{
		"type": "object",
		"properties": map[string]any{
			"id":       map[string]any{"type": "string", "description": "The reminder's id, rmd_…"},
			"in":       map[string]any{"type": "string", "description": "How long from now, e.g. \"1h\"."},
			"at":       map[string]any{"type": "string", "description": "When, as in create_reminder."},
			"schedule": map[string]any{"type": "string", "description": "What it repeats on from now on, as in create_reminder."},
			"timezone": map[string]any{"type": "string", "description": "IANA timezone for at and schedule. Empty keeps the reminder's."},
		},
		"required":             []string{"id"},
		"additionalProperties": false,
	},
}

// ReminderTools are the four, in the order they are listed.
var ReminderTools = []chatTool{CreateReminderTool, ListRemindersTool, CancelReminderTool, RescheduleReminderTool}

// IsReminderTool reports whether name is one of the reminder tools.
func IsReminderTool(name string) bool {
	for _, t := range ReminderTools {
		if t.Name == name {
			return true
		}
	}
	return false
}

// ReminderArgs reads a reminder tool's arguments.
func ReminderArgs(args map[string]any) (ReminderRequest, error) {
	var req ReminderRequest
	for key, dst := range map[string]*string{
		"id": &req.ID, "note": &req.Note, "at": &req.At, "in": &req.In, "timezone": &req.Timezone, "schedule": &req.Schedule,
	} {
		switch v := args[key].(type) {
		case nil:
		case string:
			*dst = strings.TrimSpace(v)
		default:
			return req, fmt.Errorf("%w: %s must be a string", ErrInvalidReminderCall, key)
		}
	}
	switch v := args["follow_up"].(type) {
	case nil:
	case bool:
		req.FollowUp = v
	default:
		return req, fmt.Errorf("%w: follow_up must be true or false", ErrInvalidReminderCall)
	}
	return req, nil
}

// CallReminderTool runs one reminder tool for the turn token holds.
func (c *Conductor) CallReminderTool(ctx context.Context, token, name string, req ReminderRequest) (string, error) {
	switch name {
	case CreateReminderTool.Name:
		return c.CreateReminder(ctx, token, req)
	case ListRemindersTool.Name:
		return c.ListReminders(ctx, token)
	case CancelReminderTool.Name:
		return c.CancelReminder(ctx, token, req.ID)
	case RescheduleReminderTool.Name:
		return c.RescheduleReminder(ctx, token, req)
	}
	return "", fmt.Errorf("%w: no reminder tool %q", ErrInvalidReminderCall, name)
}

// reminderPlace is who a turn's reminders are for and the conversation they are set in.
type reminderPlace struct {
	login string
	chat  store.Chat
	kind  string
	ref   string
	// followUp is whether a follow-up can run in this conversation: the web chat starts it, so
	// its answer has to reach where the conversation lives from there. A web chat's does, and a
	// Linear issue's is relayed to the issue; a Slack thread's would stay in Podium's record.
	followUp bool
}

// offersReminders reports whether the turn token holds is offered the reminder tools: a turn
// a person in Podium started in a web chat, a Slack thread or a Linear conversation, that is
// not a routine's run.
func (c *Conductor) offersReminders(ctx context.Context, token string) bool {
	_, err := c.reminderPlaceFor(ctx, token)
	return err == nil
}

// reminderPlaceFor is where the turn token holds sets reminders, or why it cannot.
func (c *Conductor) reminderPlaceFor(ctx context.Context, token string) (reminderPlace, error) {
	g, ok := c.grantFor(ctx, token)
	if !ok {
		return reminderPlace{}, ErrNoTurn
	}
	if c.store == nil || g.src == nil || !reminderSources[g.src.Kind()] || c.isRoutineTurn(g.turnID) {
		return reminderPlace{}, ErrNoReminderHere
	}
	if g.login == "" {
		return reminderPlace{}, ErrNoReminderHere
	}
	var chat store.Chat
	var err error
	if g.src.Kind() == SourceChat {
		chat, err = c.store.GetChat(ctx, g.ref)
	} else {
		var sess store.Session
		if sess, err = c.store.GetSession(ctx, g.sessionID); err == nil {
			chat, err = c.store.ChatBySourceKey(ctx, sess.SourceKey)
		}
	}
	if err != nil || chat.DeletedAt != nil {
		// Nowhere to keep it: a conversation Podium keeps no record of.
		return reminderPlace{}, ErrNoReminderHere
	}
	p := reminderPlace{login: g.login, chat: chat, kind: g.src.Kind(), ref: g.ref}
	key := chat.SourceKey
	linearKind, _ := store.LinearKind(key)
	p.followUp = c.host != nil && c.sourceOf(SourceChat) != nil &&
		(key == "" || strings.HasPrefix(key, store.ChatSourceKeyPrefix) || linearKind == store.LinearKindIssue)
	return p, nil
}

// CreateReminder is create_reminder for the turn token holds.
func (c *Conductor) CreateReminder(ctx context.Context, token string, req ReminderRequest) (string, error) {
	p, err := c.reminderPlaceFor(ctx, token)
	if err != nil {
		return "", err
	}
	if req.Note == "" {
		return "", fmt.Errorf("%w: note is required: what to remind them of", ErrInvalidReminderCall)
	}
	now := time.Now().UTC()
	due, tz, err := reminderWhen(req, "", now)
	if err != nil {
		return "", err
	}
	if req.Schedule != "" && req.FollowUp {
		return "", fmt.Errorf("%w: a reminder that repeats is only said, never followed up; work to do again and again is "+
			"a routine, which they can set up in a web chat or on the Routines page", ErrInvalidReminderCall)
	}
	mode := store.ReminderNudge
	if req.FollowUp {
		if !p.followUp {
			return "", fmt.Errorf("%w: a follow-up cannot run in this conversation (a Slack thread, or a conductor "+
				"with no host runtime); set the reminder without follow_up, and they will be told then", ErrInvalidReminderCall)
		}
		mode = store.ReminderFollowUp
	}
	r, err := c.store.CreateReminder(ctx, p.login, store.ReminderDraft{
		Note: req.Note, Mode: mode, DueAt: due, Timezone: tz, Schedule: req.Schedule,
		ChatID: p.chat.ID, SourceKind: p.kind, Ref: p.ref,
	}, now)
	if errors.Is(err, store.ErrInvalidReminder) {
		return "", fmt.Errorf("%w: %v", ErrInvalidReminderCall, err)
	}
	if err != nil {
		return "", err
	}
	if r.Repeats() {
		return fmt.Sprintf("Set reminder %s, which repeats %s (%s), first %s (%s): %q.\nEach time it will be said in this "+
			"conversation and put in their Podium inbox.\n\nTell them when it repeats and when it is first. They can see, "+
			"change or cancel it on the Reminders page (%s), or ask you.",
			r.ID, schedule.Describe(r.Schedule), r.Timezone, sayWhen(r.DueAt, r.Timezone), inWords(r.DueAt.Sub(now)), r.Note,
			c.remindersPage()), nil
	}
	then := "it will be said in this conversation and put in their Podium inbox"
	if mode == store.ReminderFollowUp {
		then = "it will be said in this conversation, you will be started here again to act on it, and it is put in their Podium inbox"
	}
	return fmt.Sprintf("Set reminder %s for %s (%s): %q.\nWhen it comes due %s.\n\n"+
		"Tell them when it is set for. They can see, move or cancel it on the Reminders page (%s), or ask you.",
		r.ID, sayWhen(r.DueAt, r.Timezone), inWords(r.DueAt.Sub(now)), r.Note, then, c.remindersPage()), nil
}

// ListReminders is list_reminders for the turn token holds.
func (c *Conductor) ListReminders(ctx context.Context, token string) (string, error) {
	p, err := c.reminderPlaceFor(ctx, token)
	if err != nil {
		return "", err
	}
	rs, err := c.store.ListReminders(ctx, p.login, store.ReminderFilter{IncludeDone: true, Limit: store.MaxPendingReminders + 5})
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	var b strings.Builder
	fmt.Fprintf(&b, "It is now %s.\n", now.Format("Mon 2 Jan 2006 15:04 MST"))
	var waiting, done []store.Reminder
	for _, r := range rs {
		if r.Status == store.ReminderPending {
			waiting = append(waiting, r)
		} else if len(done) < 5 {
			done = append(done, r)
		}
	}
	if len(waiting) == 0 {
		b.WriteString("\nThey have no reminders waiting.\n")
	} else {
		b.WriteString("\nWaiting:\n")
		for _, r := range waiting {
			fmt.Fprintf(&b, "- %s · %s (%s) · %s · %q%s\n", r.ID, sayWhen(r.DueAt, r.Timezone),
				inWords(r.DueAt.Sub(now)), r.Mode+repeating(r), r.Note, where(r, p.chat.ID))
		}
	}
	if len(done) > 0 {
		b.WriteString("\nLately:\n")
		for _, r := range done {
			fmt.Fprintf(&b, "- %s · %s · %s · %q%s\n", r.ID, r.Status, sayWhen(r.DueAt, r.Timezone), r.Note, where(r, p.chat.ID))
		}
	}
	return b.String(), nil
}

// CancelReminder is cancel_reminder for the turn token holds.
func (c *Conductor) CancelReminder(ctx context.Context, token, id string) (string, error) {
	p, err := c.reminderPlaceFor(ctx, token)
	if err != nil {
		return "", err
	}
	if id == "" {
		return "", fmt.Errorf("%w: id is required; find it with list_reminders", ErrInvalidReminderCall)
	}
	r, err := c.store.CancelReminder(ctx, p.login, id)
	if errors.Is(err, store.ErrNotFound) {
		return "", fmt.Errorf("%w: they have no reminder %s waiting to fire; list_reminders has their ids", ErrInvalidReminderCall, id)
	}
	if err != nil {
		return "", err
	}
	if r.Repeats() {
		return fmt.Sprintf("Cancelled reminder %s (%q, which repeated %s). It will not be said again.",
			r.ID, r.Note, schedule.Describe(r.Schedule)), nil
	}
	return fmt.Sprintf("Cancelled reminder %s (%q, which was for %s).", r.ID, r.Note, sayWhen(r.DueAt, r.Timezone)), nil
}

// RescheduleReminder is reschedule_reminder for the turn token holds.
func (c *Conductor) RescheduleReminder(ctx context.Context, token string, req ReminderRequest) (string, error) {
	p, err := c.reminderPlaceFor(ctx, token)
	if err != nil {
		return "", err
	}
	if req.ID == "" {
		return "", fmt.Errorf("%w: id is required; find it with list_reminders", ErrInvalidReminderCall)
	}
	old, err := c.store.GetReminder(ctx, req.ID)
	if err != nil || old.OwnerLogin != p.login {
		return "", fmt.Errorf("%w: they have no reminder %s; list_reminders has their ids", ErrInvalidReminderCall, req.ID)
	}
	now := time.Now().UTC()
	due, tz, err := reminderWhen(req, old.Timezone, now)
	if err != nil {
		return "", err
	}
	move := store.ReminderMove{DueAt: due, Timezone: tz}
	if req.Schedule != "" {
		move.Schedule = &req.Schedule
	}
	r, err := c.store.RescheduleReminder(ctx, p.login, req.ID, move, now)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return "", fmt.Errorf("%w: reminder %s was cancelled or given up on; set a new one instead", ErrInvalidReminderCall, req.ID)
	case errors.Is(err, store.ErrInvalidReminder):
		return "", fmt.Errorf("%w: %v", ErrInvalidReminderCall, err)
	case err != nil:
		return "", err
	}
	msg := fmt.Sprintf("Moved reminder %s (%q) to %s (%s).", r.ID, r.Note, sayWhen(r.DueAt, r.Timezone), inWords(r.DueAt.Sub(now)))
	if r.Repeats() {
		msg += fmt.Sprintf(" After that it repeats %s (%s).", schedule.Describe(r.Schedule), r.Timezone)
	}
	return msg + " Tell them.", nil
}

// repeating says, in a list, what a reminder repeats on and when it was last said.
func repeating(r store.Reminder) string {
	if !r.Repeats() {
		return ""
	}
	s := " · repeats " + schedule.Describe(r.Schedule)
	if r.FiredAt != nil {
		s += ", last said " + sayWhen(*r.FiredAt, r.Timezone)
	}
	return s
}

// reminderWhen reads when a reminder is for: at or in, or for one that repeats, nothing yet but
// the timezone, as the store works out its first time.
func reminderWhen(req ReminderRequest, fallback string, now time.Time) (time.Time, string, error) {
	if req.Schedule == "" {
		return ReminderTime(req.At, req.In, req.Timezone, fallback, now)
	}
	if req.At != "" || req.In != "" {
		return time.Time{}, "", fmt.Errorf("%w: give one of at, in and schedule", ErrInvalidReminderCall)
	}
	tz := req.Timezone
	if tz == "" {
		tz = fallback
	}
	return time.Time{}, tz, nil
}

func (c *Conductor) remindersPage() string {
	return strings.TrimSuffix(c.publicURL, "/") + "/agent/reminders"
}

// where says, in a list, that a reminder was set in another conversation than this one.
func where(r store.Reminder, here string) string {
	switch {
	case r.ChatID == "":
		return " · inbox only"
	case r.ChatID != here:
		return " · set in another conversation"
	}
	return ""
}

// sayWhen is a reminder's time as its owner reads it.
func sayWhen(t time.Time, tz string) string {
	return t.In(routineLocation(tz)).Format("Mon 2 Jan 2006 15:04 MST")
}

// inWords says how far away d is, roughly: "in 3 hours", "2 days ago".
func inWords(d time.Duration) string {
	past := d < 0
	if past {
		d = -d
	}
	var s string
	switch {
	case d < time.Minute:
		return "now"
	case d < time.Hour:
		s = count(int(d.Round(time.Minute)/time.Minute), "minute")
	case d < 48*time.Hour:
		s = count(int(d.Round(time.Hour)/time.Hour), "hour")
	default:
		s = count(int(d.Round(24*time.Hour)/(24*time.Hour)), "day")
	}
	if past {
		return s + " ago"
	}
	return "in " + s
}

func count(n int, unit string) string {
	return strconv.Itoa(n) + " " + plural(n, unit, unit+"s")
}

// relative reads "90m", "2h", "1h30m", "3d", "1w", "2d4h".
var relative = regexp.MustCompile(`^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$`)

// localLayouts are the forms at may take without an offset, read in the timezone.
var localLayouts = []string{"2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02 15:04:05", "2006-01-02 15:04"}

// ReminderTime reads a reminder's time: at (a time with an offset, or a local time in tz) or in
// (a span from now), exactly one of them. An empty tz is fallback, then UTC. It returns the
// moment and the timezone it is to be said in.
func ReminderTime(at, in, tz, fallback string, now time.Time) (time.Time, string, error) {
	tz = strings.TrimSpace(tz)
	if tz == "" {
		tz = fallback
	}
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return time.Time{}, "", fmt.Errorf("%w: %q is not an IANA timezone, such as \"America/Toronto\"", ErrInvalidReminderCall, tz)
	}
	at, in = strings.TrimSpace(at), strings.ReplaceAll(strings.ToLower(strings.TrimSpace(in)), " ", "")
	switch {
	case at != "" && in != "":
		return time.Time{}, "", fmt.Errorf("%w: give at or in, not both", ErrInvalidReminderCall)
	case in != "":
		m := relative.FindStringSubmatch(in)
		if m == nil || in == "" {
			return time.Time{}, "", fmt.Errorf("%w: in is a span such as \"45m\", \"2h\", \"1h30m\", \"3d\" or \"1w\", not %q", ErrInvalidReminderCall, in)
		}
		var d time.Duration
		for i, unit := range []time.Duration{7 * 24 * time.Hour, 24 * time.Hour, time.Hour, time.Minute} {
			if m[i+1] == "" {
				continue
			}
			n, _ := strconv.Atoi(m[i+1])
			d += time.Duration(n) * unit
		}
		if d <= 0 {
			return time.Time{}, "", fmt.Errorf("%w: in must be some time from now", ErrInvalidReminderCall)
		}
		// On a whole minute, as people say times, and never before the span asked for: "in 1
		// minute" said at 10:00:58 is 10:02, not two seconds away at 10:01.
		due := now.Add(d)
		if t := due.Truncate(time.Minute); t.Before(due) {
			due = t.Add(time.Minute)
		}
		return due, tz, nil
	case at != "":
		if t, err := time.Parse(time.RFC3339, at); err == nil {
			return t.UTC(), tz, nil
		}
		for _, layout := range localLayouts {
			if t, err := time.ParseInLocation(layout, at, loc); err == nil {
				return t.UTC(), tz, nil
			}
		}
		return time.Time{}, "", fmt.Errorf("%w: at is a date and time such as \"2026-12-22T09:00\", not %q", ErrInvalidReminderCall, at)
	}
	return time.Time{}, "", fmt.Errorf("%w: say when, with at, in or schedule", ErrInvalidReminderCall)
}
