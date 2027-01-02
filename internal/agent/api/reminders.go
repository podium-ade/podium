package api

// Reminders (docs/agent.md, "Reminders"): the Reminders page's RPCs. Every one answers for the
// caller's own reminders: a reminder is its owner's alone, and nobody else's are visible, the
// dev token's included.

import (
	"context"
	"errors"
	"strings"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/podium-ade/podium/internal/agent/store"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
)

// ListReminders is the caller's reminders.
func (s *AgentService) ListReminders(
	ctx context.Context, req *connect.Request[agentv1.ListRemindersRequest],
) (*connect.Response[agentv1.ListRemindersResponse], error) {
	login, err := requireLogin(ctx)
	if err != nil {
		return nil, err
	}
	rs, err := s.store.ListReminders(ctx, login, store.ReminderFilter{
		IncludeDone: req.Msg.GetIncludeDone(), ChatID: strings.TrimSpace(req.Msg.GetChatId()), Limit: int(req.Msg.GetLimit()),
	})
	if err != nil {
		return nil, storeError(err)
	}
	titles := map[string]string{}
	out := make([]*agentv1.Reminder, 0, len(rs))
	for _, r := range rs {
		out = append(out, s.reminderToProto(ctx, r, titles))
	}
	prefs, err := s.store.GetReminderPrefs(ctx, login)
	if err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&agentv1.ListRemindersResponse{
		Reminders: out, SlackDmAvailable: s.slackDirectory() != nil, MaxPending: store.MaxPendingReminders,
		Prefs: &agentv1.ReminderPrefs{SlackDm: prefs.SlackDM},
	}), nil
}

// SetReminderPrefs records how the caller wants to be told of their reminders. Every reminder
// on Slack is refused while Slack is not connected, as one reminder on Slack is; turning it
// off never is.
func (s *AgentService) SetReminderPrefs(
	ctx context.Context, req *connect.Request[agentv1.SetReminderPrefsRequest],
) (*connect.Response[agentv1.SetReminderPrefsResponse], error) {
	login, err := requireLogin(ctx)
	if err != nil {
		return nil, err
	}
	want := req.Msg.GetPrefs().GetSlackDm()
	if want && s.slackDirectory() == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			errors.New("slack is not connected, so reminders cannot be sent there"))
	}
	prefs, err := s.store.SetReminderPrefs(ctx, login, store.ReminderPrefs{SlackDM: want})
	if err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&agentv1.SetReminderPrefsResponse{
		Prefs: &agentv1.ReminderPrefs{SlackDm: prefs.SlackDM},
	}), nil
}

// CreateReminder sets a reminder with no conversation for the caller.
func (s *AgentService) CreateReminder(
	ctx context.Context, req *connect.Request[agentv1.CreateReminderRequest],
) (*connect.Response[agentv1.CreateReminderResponse], error) {
	login, err := requireLogin(ctx)
	if err != nil {
		return nil, err
	}
	if req.Msg.GetSlackDm() && s.slackDirectory() == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			errors.New("slack is not connected, so a reminder cannot be sent there; set it without Slack"))
	}
	var due time.Time
	if req.Msg.GetDueAt() != nil {
		due = req.Msg.GetDueAt().AsTime()
	}
	r, err := s.store.CreateReminder(ctx, login, store.ReminderDraft{
		Note: req.Msg.GetNote(), DueAt: due, Timezone: req.Msg.GetTimezone(), SlackDM: req.Msg.GetSlackDm(),
		Schedule: req.Msg.GetSchedule(),
	}, time.Now().UTC())
	if err != nil {
		return nil, reminderError(err)
	}
	return connect.NewResponse(&agentv1.CreateReminderResponse{Reminder: s.reminderToProto(ctx, r, nil)}), nil
}

// CancelReminder cancels one of the caller's reminders that has not fired.
func (s *AgentService) CancelReminder(
	ctx context.Context, req *connect.Request[agentv1.CancelReminderRequest],
) (*connect.Response[agentv1.CancelReminderResponse], error) {
	login, err := requireLogin(ctx)
	if err != nil {
		return nil, err
	}
	r, err := s.store.CancelReminder(ctx, login, req.Msg.GetId())
	if err != nil {
		return nil, reminderError(err)
	}
	return connect.NewResponse(&agentv1.CancelReminderResponse{Reminder: s.reminderToProto(ctx, r, nil)}), nil
}

// RescheduleReminder moves one of the caller's reminders, or arms one that fired again.
func (s *AgentService) RescheduleReminder(
	ctx context.Context, req *connect.Request[agentv1.RescheduleReminderRequest],
) (*connect.Response[agentv1.RescheduleReminderResponse], error) {
	login, err := requireLogin(ctx)
	if err != nil {
		return nil, err
	}
	tz := strings.TrimSpace(req.Msg.GetTimezone())
	if tz == "" {
		old, err := s.store.GetReminder(ctx, req.Msg.GetId())
		if err != nil || old.OwnerLogin != login {
			return nil, reminderError(store.ErrNotFound)
		}
		tz = old.Timezone
	}
	var due time.Time
	if req.Msg.GetDueAt() != nil {
		due = req.Msg.GetDueAt().AsTime()
	}
	r, err := s.store.RescheduleReminder(ctx, login, req.Msg.GetId(),
		store.ReminderMove{DueAt: due, Timezone: tz, Schedule: req.Msg.Schedule}, time.Now().UTC())
	if err != nil {
		return nil, reminderError(err)
	}
	return connect.NewResponse(&agentv1.RescheduleReminderResponse{Reminder: s.reminderToProto(ctx, r, nil)}), nil
}

// reminderError is a store error as the Reminders page shows it to the person: a sentence about
// their reminder, not the store's wording, which names them by login and says where it failed.
func reminderError(err error) error {
	switch {
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound,
			errors.New("that reminder is not waiting any more: it fired or was cancelled, maybe in another tab"))
	case errors.Is(err, store.ErrInvalidReminder):
		return connect.NewError(connect.CodeInvalidArgument,
			errors.New(strings.TrimPrefix(err.Error(), store.ErrInvalidReminder.Error()+": ")))
	}
	return storeError(err)
}

// reminderToProto is r as the page shows it, with its conversation's title. titles caches the
// titles a list has already read.
func (s *AgentService) reminderToProto(ctx context.Context, r store.Reminder, titles map[string]string) *agentv1.Reminder {
	out := &agentv1.Reminder{
		Id: r.ID, Note: r.Note, Mode: r.Mode, DueAt: timestamppb.New(r.DueAt), Timezone: r.Timezone,
		ChatId: r.ChatID, SourceKind: r.SourceKind, SlackDm: r.SlackDM, Status: r.Status, Failure: r.Failure,
		CreatedAt: timestamppb.New(r.CreatedAt), Schedule: r.Schedule,
	}
	if r.FiredAt != nil {
		out.FiredAt = timestamppb.New(*r.FiredAt)
	}
	if r.ChatID != "" {
		title, ok := titles[r.ChatID]
		if !ok {
			if c, err := s.store.GetChat(ctx, r.ChatID); err == nil {
				title = c.Title
			}
			if titles != nil {
				titles[r.ChatID] = title
			}
		}
		out.ChatTitle = title
	}
	return out
}
