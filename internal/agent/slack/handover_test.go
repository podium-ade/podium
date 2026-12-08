package slack

import (
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/conductor"
)

// taskSays is what the delegated task's relay posts: its playbook speaking, about its task.
func taskSays(kind, text string) conductor.Outbound {
	return conductor.Outbound{Type: kind, Text: text, TaskID: "task_1", Speaker: conductor.Speaker{Playbook: "coder"}}
}

// posted is the text of every chat.postMessage, in order.
func posted(t *testing.T, f *fakeSlack) []string {
	t.Helper()
	var out []string
	for _, m := range f.methods() {
		if m == "chat.postMessage" {
			out = append(out, f.form(t, "chat.postMessage", len(out)).Get("text"))
		}
	}
	return out
}

// reactions is every reaction added or removed, in order, as "+name" or "-name".
func reactions(t *testing.T, f *fakeSlack) []string {
	t.Helper()
	var out []string
	adds, removes := 0, 0
	for _, m := range f.methods() {
		switch m {
		case "reactions.add":
			out = append(out, "+"+f.form(t, m, adds).Get("name"))
			adds++
		case "reactions.remove":
			out = append(out, "-"+f.form(t, m, removes).Get("name"))
			removes++
		}
	}
	return out
}

// The whole of "do X": the turn works, hands the work to a task and ends; the task works and
// answers. The thread shows one steps message, which the task's steps fill, and one answer —
// nothing of the hand-over — and the question stays ⏳ until the answer is in. The reactions
// are a workspace without agent sessions; with them, the session stays processing instead
// (TestAHandedOverTurnKeepsItsSessionWorkingForTheTask).
func TestAHandedOverTurnKeepsOneStepsMessageForTheTask(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.2"}`)
	s := withoutSessions(testSource(t, f))
	ctx := t.Context()

	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionWorking))
	activity(t, s, stepsRef, toolDoc("read", "filePath", "README.md"))
	activity(t, s, stepsRef, toolDoc("podium_delegate", "playbook", "coder"))
	s.HandedOver(ctx, stepsRef, "dlg_1", false)

	// The turn's own words about handing it over, the held announcement, and its end.
	_, err := s.Post(ctx, stepsRef, conductor.Outbound{Type: conductor.OutFinal, Text: "I've started a task for this."})
	require.NoError(t, err)
	_, err = s.Post(ctx, stepsRef, conductor.Outbound{
		Type: conductor.OutProgress, Text: "Working on this in a `coder` task: do X", TaskID: "task_1",
		Speaker: conductor.Speaker{Playbook: "coder"}, Handoff: true,
	})
	require.NoError(t, err)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))
	assert.Equal(t, []string{"+hourglass_flowing_sand"}, reactions(t, f), "not done while the task works")

	// The task's steps go into the same message.
	activity(t, s, stepsRef, toolDoc("bash", "command", "go test ./..."))
	_, err = s.Post(ctx, stepsRef, taskSays(conductor.OutProgress, conductor.ProgressPrefix+"Tests pass; writing it up"))
	require.NoError(t, err)
	last := planOf(t, f, "chat.update", len(slices.DeleteFunc(f.methods(), func(m string) bool { return m != "chat.update" }))-1)
	assert.Equal(t, []string{"Read 1 file, ran 1 command", "Tests pass; writing it up"}, titles(last),
		"the turn's steps and the task's, in one message, and no card for the delegation")
	assert.Equal(t, "200.1", f.form(t, "chat.update", 0).Get("ts"))

	// The task answers: the steps end above it, and the question is done.
	_, err = s.Post(ctx, stepsRef, taskSays(conductor.OutFinal, "Done: X is in."))
	require.NoError(t, err)
	s.HandoverEnded(ctx, stepsRef, "dlg_1", false)

	assert.Equal(t, []string{"⏳ Working on it", "Done: X is in."}, posted(t, f),
		"one steps message and one answer, nothing else")
	n := len(slices.DeleteFunc(f.methods(), func(m string) bool { return m != "chat.update" }))
	ended := planOf(t, f, "chat.update", n-1)
	assert.Regexp(t, `^Worked for \d+s · 2 steps$`, ended.Title, "the turn's card and the task's, counted together")
	assert.Equal(t, []string{"+hourglass_flowing_sand", "-hourglass_flowing_sand", "+white_check_mark"}, reactions(t, f))
	s.stepsMu.Lock()
	assert.Empty(t, s.handovers)
	assert.Empty(t, s.steps)
	s.stepsMu.Unlock()
}

// A delegation that failed to start was never handed over, so what the turn says about it is
// said, and its outcome is shown when it ends.
func TestATurnWhoseDelegationDidNotStartSaysWhy(t *testing.T) {
	f := newFakeSlack(t)
	s := withoutSessions(testSource(t, f))
	ctx := t.Context()

	_, err := s.Post(ctx, stepsRef, conductor.Outbound{Type: conductor.OutFinal, Text: "The `coder` task could not start: no node."})
	require.NoError(t, err)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))

	assert.Equal(t, []string{"The `coder` task could not start: no node."}, posted(t, f))
	assert.Equal(t, []string{"-hourglass_flowing_sand", "+white_check_mark"}, reactions(t, f))
}

// A task that fails says so, and the question is marked failed: the work handed over is what
// the outcome is about.
func TestAHandedOverTaskThatFailsSaysSo(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	s := withoutSessions(testSource(t, f))
	ctx := t.Context()

	activity(t, s, stepsRef, toolDoc("read", "filePath", "README.md"))
	s.HandedOver(ctx, stepsRef, "dlg_1", false)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))
	_, err := s.Post(ctx, stepsRef, taskSays(conductor.OutFailure, "The task failed."))
	require.NoError(t, err)
	s.HandoverEnded(ctx, stepsRef, "dlg_1", true)

	assert.Equal(t, []string{"⏳ Working on it", "The task failed."}, posted(t, f))
	assert.Regexp(t, `^Stopped after \d+s · 1 step$`, planOf(t, f, "chat.update", 0).Title)
	assert.Equal(t, []string{"-hourglass_flowing_sand", "+x"}, reactions(t, f))
}

// A task that answers before the turn that started it has ended: the steps end above the
// answer, the turn's own words are still left unsaid, and the turn's outcome is shown when
// it comes.
func TestATaskThatAnswersBeforeItsTurnEnds(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.2"}`)
	s := withoutSessions(testSource(t, f))
	ctx := t.Context()

	activity(t, s, stepsRef, toolDoc("read", "filePath", "README.md"))
	s.HandedOver(ctx, stepsRef, "dlg_1", false)
	_, err := s.Post(ctx, stepsRef, taskSays(conductor.OutFinal, "Short answer: yes."))
	require.NoError(t, err)
	s.HandoverEnded(ctx, stepsRef, "dlg_1", false)
	assert.Empty(t, reactions(t, f), "the turn has not ended")

	_, err = s.Post(ctx, stepsRef, conductor.Outbound{Type: conductor.OutFinal, Text: "Started a task."})
	require.NoError(t, err)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))

	assert.Equal(t, []string{"⏳ Working on it", "Short answer: yes."}, posted(t, f))
	assert.Equal(t, []string{"-hourglass_flowing_sand", "+white_check_mark"}, reactions(t, f))
	s.stepsMu.Lock()
	assert.Empty(t, s.handovers)
	s.stepsMu.Unlock()
}

// With agent sessions, the work handed over is shown working by the session: it stays
// processing while the task works and ends with the task's answer, and nothing goes on the
// question.
func TestAHandedOverTurnKeepsItsSessionWorkingForTheTask(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	s := testSource(t, f)
	ctx := t.Context()

	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionWorking))
	s.HandedOver(ctx, stepsRef, "dlg_1", false)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))
	assert.Equal(t, []string{"processing"}, sessionStatuses(t, f), "not over while the task works")

	_, err := s.Post(ctx, stepsRef, taskSays(conductor.OutFinal, "Done: X is in."))
	require.NoError(t, err)
	s.HandoverEnded(ctx, stepsRef, "dlg_1", false)

	assert.Equal(t, []string{"processing", "active"}, sessionStatuses(t, f))
	assert.Empty(t, reactions(t, f), "the session said it was working, and the answer says how it went")
}

// A task moved to a follow-up leaves the first question finished: its steps end and its
// outcome, held while the task worked, is shown. The follow-up gets the task from there.
func TestATaskMovedToAFollowUpFinishesTheFirstQuestion(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.1"}`)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.2"}`)
	f.reply("chat.postMessage", `{"ok":true,"channel":"C1","ts":"200.3"}`)
	s := withoutSessions(testSource(t, f))
	ctx := t.Context()
	followUp := Ref("C1", "100.1", "100.12")

	activity(t, s, stepsRef, toolDoc("read", "filePath", "README.md"))
	s.HandedOver(ctx, stepsRef, "dlg_1", false)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))

	// The follow-up's turn injects into the task, which now answers under it.
	s.HandoverEnded(ctx, stepsRef, "dlg_1", false)
	s.HandedOver(ctx, followUp, "dlg_1", false)
	_, err := s.Post(ctx, followUp, conductor.Outbound{Type: conductor.OutFinal, Text: "I've passed that on."})
	require.NoError(t, err)
	require.NoError(t, s.React(ctx, followUp, conductor.ReactionDone))
	activity(t, s, followUp, toolDoc("edit", "filePath", "main.go"))
	_, err = s.Post(ctx, followUp, taskSays(conductor.OutFinal, "Switched to main."))
	require.NoError(t, err)
	s.HandoverEnded(ctx, followUp, "dlg_1", false)

	assert.Equal(t, []string{"⏳ Working on it", "⏳ Working on it", "Switched to main."}, posted(t, f),
		"one steps message under each question, and the one answer, under the follow-up")
	assert.Equal(t, "100.9", f.form(t, "reactions.add", 0).Get("timestamp"))
	assert.Equal(t, "100.12", f.form(t, "reactions.add", 1).Get("timestamp"))
}

// Saying a hand-over ended twice, or for a delegation never handed over, is nothing.
func TestAnUnknownHandoverEndIsNothing(t *testing.T) {
	f := newFakeSlack(t)
	s := testSource(t, f)
	s.HandoverEnded(t.Context(), stepsRef, "dlg_1", false)
	s.HandedOver(t.Context(), stepsRef, "dlg_1", false)
	s.HandoverEnded(t.Context(), stepsRef, "dlg_2", true)
	assert.Empty(t, f.methods())
	assert.True(t, s.handedOver(stepsRef))
}

// The last delegation to end under a message decides its outcome: a task the watchdog
// replaced ends failed, and the replacement that answered is what the question got.
func TestTheLastDelegationToEndDecidesTheOutcome(t *testing.T) {
	f := newFakeSlack(t)
	s := withoutSessions(testSource(t, f))
	ctx := t.Context()

	s.HandedOver(ctx, stepsRef, "dlg_1", false)
	require.NoError(t, s.React(ctx, stepsRef, conductor.ReactionDone))
	s.HandedOver(ctx, stepsRef, "dlg_2", false)
	s.HandoverEnded(ctx, stepsRef, "dlg_1", true)
	assert.Empty(t, reactions(t, f), "the replacement is still working")
	s.HandoverEnded(ctx, stepsRef, "dlg_2", false)
	assert.Equal(t, []string{"-hourglass_flowing_sand", "+white_check_mark"}, reactions(t, f))
}
