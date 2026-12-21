package slack

// Work handed over: a question the assistant's turn gave to a delegated task, shown as the
// one piece of work the person asked for. A thread reads question → one steps message → one
// answer, and the outcome on the question once that answer is in. How the conductor split the
// work — the assistant's turn, the task, a follow-up injected into the task — does not show:
//
//   - the turn's steps message stays open when the turn ends, and the task's steps fill it;
//   - the turn's own answer is left unsaid: it is about handing the work over ("I've started
//     a task for this"), and the task's answer is the answer. A delegation that failed to
//     start was never handed over, so what the turn says about that is said;
//   - the turn's outcome — the agent session ending, or ✅ or ❌ where there are no sessions —
//     waits for the task's answer, so the question is not shown done while the work goes on;
//   - the "Working on this in a … task" line is never said (Post).
//
// The web chat's copy of the thread keeps every one of these: the conductor still posts and
// records them, and only this source leaves them unsaid.

import (
	"context"
	"time"

	"github.com/podium-ade/podium/internal/agent/conductor"
)

// handover is the delegated work answering one message.
type handover struct {
	// ids are the delegations answering under the message now.
	ids map[string]bool
	// turnOver is a turn's outcome that arrived while the work went on, and is held until the
	// last delegation answers; for a delegation resumed after a restart, a turn long over.
	turnOver bool
	// answered is that every delegation has answered while the turn was still going. The
	// entry stays so the turn's own words are still left unsaid; its outcome ends it.
	answered bool
	// failed is whether the last delegation to end under the message failed. The last, not
	// any: a task the watchdog replaced ends failed while its replacement goes on, and the
	// replacement's answer is what the question got.
	failed bool
	since  time.Time
}

// HandedOver implements conductor.Handover.
func (s *Source) HandedOver(_ context.Context, ref, id string, turnEnded bool) {
	now := time.Now()
	s.stepsMu.Lock()
	defer s.stepsMu.Unlock()
	for key, h := range s.handovers {
		if now.Sub(h.since) > stepsTTL {
			delete(s.handovers, key)
		}
	}
	if s.handovers == nil {
		s.handovers = map[string]*handover{}
	}
	h := s.handovers[ref]
	if h == nil {
		h = &handover{ids: map[string]bool{}, since: now}
		s.handovers[ref] = h
	}
	h.ids[id] = true
	h.answered = false
	if turnEnded {
		h.turnOver = true
	}
}

// HandoverEnded implements conductor.Handover. When the last delegation under ref has
// answered, its steps message ends; if the turn's outcome is waiting, it is shown now.
func (s *Source) HandoverEnded(ctx context.Context, ref, id string, failed bool) {
	s.stepsMu.Lock()
	h := s.handovers[ref]
	if h == nil || !h.ids[id] {
		s.stepsMu.Unlock()
		return
	}
	delete(h.ids, id)
	h.failed = failed
	if len(h.ids) > 0 {
		s.stepsMu.Unlock()
		return
	}
	over, failed := h.turnOver, h.failed
	if over {
		delete(s.handovers, ref)
	} else {
		h.answered = true
	}
	s.stepsMu.Unlock()

	if !over {
		// The turn is still going and its outcome will end what is open.
		s.endSteps(ctx, ref, failed, false)
		return
	}
	outcome := conductor.ReactionDone
	if failed {
		outcome = conductor.ReactionFailed
	}
	if err := s.React(ctx, ref, outcome); err != nil {
		s.logger.WarnContext(ctx, "showing the outcome of the work handed to a task failed", "ref", ref, "error", err)
	}
}

// holdOutcome reports whether a turn's outcome on ref waits for the work it handed over, and
// notes that it came. Once that work has answered, the outcome is the turn's to show, and
// failed says whether the work handed over failed, which the outcome then has to say.
func (s *Source) holdOutcome(ref string) (hold, failed bool) {
	s.stepsMu.Lock()
	defer s.stepsMu.Unlock()
	h := s.handovers[ref]
	if h == nil {
		return false, false
	}
	if h.answered {
		delete(s.handovers, ref)
		return false, h.failed
	}
	h.turnOver = true
	return true, false
}

// handedOver reports whether the work under ref was handed to a delegated task.
func (s *Source) handedOver(ref string) bool {
	s.stepsMu.Lock()
	defer s.stepsMu.Unlock()
	return s.handovers[ref] != nil
}

// turnsOwn reports whether out is the assistant's own turn speaking, rather than a task, a
// task the turn delegated, or the conductor about a task.
func turnsOwn(out conductor.Outbound) bool {
	return out.TaskID == "" && out.Playbook == ""
}

var _ conductor.Handover = (*Source)(nil)
