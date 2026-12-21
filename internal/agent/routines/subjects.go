package routines

// A routine on Linear events that runs in each ticket's conversation (docs/agent.md, "On a
// Linear event"). Its waiting events are grouped by what they are about, and each group runs as
// a turn in that issue's or project's conversation: the same session every agent session on the
// issue is a turn of (linear:<issue id>), which holds everything said about it — delegations,
// @mentions, other routines' runs and the tasks they started. The run reads all of that, and
// decides whether its events are new work, a duplicate, or something to add to work already
// running. Events about a cycle or a label are no conversation, and run in the routine's own
// chat, opened the first time one does.
//
// It is still one run of the routine at a time. The routine's state is one object, rewritten by
// every run; two runs in two conversations would each write their own and the later would
// overwrite the earlier. So a tick starts the subject that has waited longest, and the others
// wait for the ticks after it. A subject whose conversation is busy — a turn is running or
// waiting there — is passed over for the next one that is not: its events wait for the
// conversation, as a second prompt in it would.
//
// A routine that starts a playbook right away keeps no state, so it may run in up to
// ParallelRuns conversations at once (store.Routine.RunsAtOnce): a tick starts as many of the
// subjects that waited longest as it has room for, passing over a conversation one of its runs
// is still in as well as a busy one. Its task outlives the turn that started it, so the
// conversation does not read busy while the task works; the run does, until the task ends.

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/podium-ade/podium/internal/agent/store"
)

// ConversationPreamble is put before the instruction of a run in an issue's or project's
// conversation. That conversation is shared with every other turn about the issue, so the run is
// told where it is, and that it decides whether its events are anything new.
const ConversationPreamble = "This run is a turn in the conversation of the Linear issue or project its " +
	"events are about. Earlier turns on it — people who delegated or mentioned you on it, other routines' " +
	"runs, and the tasks any of them started — are in the conversation above, and tasks still running " +
	"are in your brief. Do not redo work that is done or start work that is already running: when the " +
	"events ask for nothing new, finish idle; when a running task should know about them, add to that " +
	"task instead of starting another.\n\n"

// PullRequestPreamble is ConversationPreamble for a run in a pull request's conversation: the
// chat its reviews, the people who mentioned the App on it and every web message about it are in.
const PullRequestPreamble = "This run is a turn in the conversation of the pull request its events are " +
	"about. Earlier turns on it — its reviews, people who mentioned you on it or wrote in its chat, other " +
	"routines' runs, and the tasks any of them started — are in the conversation above, and tasks still " +
	"running are in your brief. Do not redo work that is done or start work that is already running: when " +
	"the events ask for nothing new, finish idle; when a running task should know about them, add to that " +
	"task instead of starting another.\n\n"

// preambleFor is what a run in the conversation key is told first.
func preambleFor(key string) string {
	if store.IsGitHubConversation(key) {
		return PullRequestPreamble
	}
	return ConversationPreamble
}

// perSubject reports whether r's events run in each ticket's conversation on this scheduler.
func (s *Scheduler) perSubject(r store.Routine) bool {
	return s.subjects != nil && r.PerSubject()
}

// fireSubjects runs the subject of r's waiting events that has waited longest and whose
// conversation is free, or leaves them all waiting.
func (s *Scheduler) fireSubjects(ctx context.Context, r store.Routine, now time.Time) {
	running, err := s.subjects.RunningRoutineRunKeys(ctx, r.ID)
	if err != nil {
		s.logger.WarnContext(ctx, "asking whether a routine has a run going failed", "routine_id", r.ID, "error", err)
		return
	}
	room := r.RunsAtOnce() - len(running)
	if room <= 0 {
		s.logger.DebugContext(ctx, "a routine's events wait: as many runs of it as may go at once are going",
			"routine_id", r.ID, "running", len(running))
		return
	}
	subjects, err := s.subjects.PendingRoutineSubjects(ctx, r.ID)
	if err != nil {
		s.logger.WarnContext(ctx, "listing what a routine's Linear events are about failed", "routine_id", r.ID, "error", err)
		return
	}
	started := 0
	for _, sub := range subjects {
		if ctx.Err() != nil {
			return
		}
		key := store.ConversationKey(sub.Key)
		if slices.Contains(running, key) {
			// One run of the routine per conversation: its events wait for that run to end.
			continue
		}
		var busy bool
		if key != "" {
			busy, err = s.keyBusy(ctx, key)
		} else {
			// Events about a cycle, a label, a push to a branch or nothing in particular run
			// in the routine's own chat, which may not be open yet.
			busy, err = s.busy(ctx, r)
		}
		if err != nil {
			s.logger.WarnContext(ctx, "asking whether a routine's conversation is busy failed",
				"routine_id", r.ID, "subject", sub.Key, "error", err)
			return
		}
		if busy {
			continue
		}
		// Each run is its own row, unique by routine, time and trigger: runs started in one
		// tick are told apart by a microsecond each.
		at := now.Add(time.Duration(started) * time.Microsecond)
		if _, err := s.startEventRun(ctx, r, at, &sub); err != nil && !errors.Is(err, errClaimed) {
			s.logger.InfoContext(ctx, "a routine's events did not run", "routine_id", r.ID,
				"subject", sub.Key, "reason", err)
		}
		// Whether or not this one started, it counts against the room: a run that failed to
		// start must not let the tick try every subject in turn.
		started++
		running = append(running, key)
		if started >= room {
			return
		}
	}
}

// subjectConversation is the chat of the conversation sub's run goes in — a Linear issue's or
// project's, or a pull request's — opened now when it has none, and records it on the run. The
// routine's owner is recorded as somebody who may read it (store.NoteRoutineReader): as having
// touched the issue, or with a viewer's row on the pull request's chat. A pull request's author
// who is a Podium person is made an editor of it (store.NotePullRequestAuthors).
func (s *Scheduler) subjectConversation(ctx context.Context, r store.Routine, run store.RoutineRun, key, title string) (string, error) {
	chat, created, err := s.subjects.EnsureConversation(ctx, key, title)
	if err != nil {
		return "", err
	}
	if created {
		s.logger.InfoContext(ctx, "opened a conversation for a routine's run", "routine_id", r.ID,
			"source_key", key, "chat_id", chat.ID)
	}
	if err := s.subjects.SetRoutineRunChat(ctx, run.ID, chat.ID); err != nil {
		// The run still goes ahead: the chat it is in is only what its run list links to.
		s.logger.WarnContext(ctx, "recording the conversation of a routine run failed", "run_id", run.ID, "error", err)
	}
	if r.OwnerLogin != "" {
		if err := s.subjects.NoteRoutineReader(ctx, key, chat.ID, r.OwnerLogin); err != nil {
			s.logger.WarnContext(ctx, "recording a routine's owner on its conversation failed", "run_id", run.ID, "error", err)
		}
	}
	if store.IsGitHubConversation(key) {
		if err := s.subjects.NotePullRequestAuthors(ctx, run.ID, chat.ID); err != nil {
			s.logger.WarnContext(ctx, "recording a pull request's author on its conversation failed", "run_id", run.ID, "error", err)
		}
	}
	return chat.ID, nil
}
