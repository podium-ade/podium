package slack

// A turn's thinking steps: one reply in the thread holding a plan block — Slack's own
// task-card UI — that is edited as the turn works. It replaces the "⏳ …" progress message,
// which said only the latest thing.
//
// It is CONDENSED. A turn can make hundreds of tool calls — a simple question often makes
// thirty — and a thread is a conversation, not a log; the Podium chat keeps every step whole.
// So:
//
//   - every tool call between two of the model's own progress lines is ONE card, headed by
//     what the stretch did ("Read 6 files, ran 4 commands, ran 2 searches"), the newest calls
//     inside it. Measured on real turns, that is two cards for a typical turn where a card
//     per run of one kind of call was four, and six at the 90th percentile where it was 36;
//   - a progress line — the model's own words between tool calls — is a card of its own;
//   - a thought is never a card: the latest one is the plan's title while the turn works,
//     which is what "thinking" looks like without a line per thought;
//   - only the newest maxShownSteps cards are shown, everything before them folded into one
//     "N earlier steps" card;
//   - the finished title says how long the turn took and how many of these cards it came to
//     ("Worked for 42s · 3 steps"), folded ones included: the condensed count, not one per
//     tool call.
//
// It is an ordinary message edited with chat.update, not one of Slack's streamed messages:
// a stream is finalised by Slack ten minutes after it starts, and a turn runs for longer
// than that. Slack accepts the same plan block on chat.postMessage and chat.update.
//
// A steps message ends when the turn says something durable — an answer, a failure, a
// question — so it always sits directly above what it led to. Steps after that (a turn
// carrying on once a question is answered) start a new one below. The turn's outcome
// (React) ends it too, and forgets it.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/slack-go/slack"

	"github.com/podium-ade/podium/internal/agent/conductor"
)

const (
	// maxShownSteps is the most cards one steps message shows, the "earlier steps" card
	// included. Slack's own cap is 50 tasks a plan; this is about what a reader takes in.
	maxShownSteps = 6
	// maxStepTitleRunes keeps a card's title, and the plan's, to one line. Slack caps a
	// streamed task's title at 256 characters and documents nothing for the block.
	maxStepTitleRunes = 200
	// maxStepDetailRunes is the most of a progress line kept under its title.
	maxStepDetailRunes = 2000
	// maxStepTargets is how many of a work card's calls it lists, newest last.
	maxStepTargets = 8
	// stepsInterval is the least time between two edits of one steps message. A turn can
	// make several tool calls a second, and every write shares the one-per-second limiter
	// with the answer itself.
	stepsInterval = 2 * time.Second
	// stepsTTL is how long a steps message nobody ended is remembered. A turn always ends
	// with an outcome (React); this is only for a conductor that never sent one.
	stepsTTL = 24 * time.Hour
	// stepsFlushTimeout bounds one deferred edit, which has no caller's context to inherit.
	stepsFlushTimeout = 30 * time.Second
)

// stepsBlockID is the plan's block_id, the same on every post and edit (see plan).
const stepsBlockID = "podium-steps"

// stepsWorking is the plan's title while the turn works and has not thought out loud yet.
const stepsWorking = "Working on it"

// turnSteps is one steps message. Its mutex is held across the Slack calls that post and
// edit it, so two edits never race and an older plan never lands over a newer one.
type turnSteps struct {
	mu      sync.Mutex
	channel string
	thread  string
	// ts is the message, empty until it has been posted.
	ts      string
	started time.Time
	// cards are the newest cards; earlier is how many cards were folded out of them.
	cards   []card
	earlier int
	next    int
	// thought is the latest thing the turn thought, the title while it works.
	thought string
	// final is the title once the message has ended, empty until then.
	final string
	// ended is a steps message that has said its last: the next step starts a new one.
	ended bool
	// gone is a message Slack will no longer edit (deleted by somebody, or refused). Its
	// steps are dropped rather than retried forever.
	gone     bool
	dirty    bool
	lastEdit time.Time
	timer    *time.Timer
}

// card is one task card: a stretch of tool calls, or one progress line.
type card struct {
	id string
	// work is a stretch of tool calls; false is a progress line.
	work bool
	// kinds are the kinds of call the stretch made, in the order each first came; calls
	// counts them, and files holds the distinct targets of a kind that touches files, which
	// is what "read 6 files" counts. failed is how many calls failed.
	kinds  []string
	calls  map[string]int
	files  map[string]map[string]bool
	failed int
	// recent are the newest maxStepTargets calls as lines, newest last.
	recent []string
	// title and details are a progress line's.
	title   string
	details string
}

// workKind is how one kind of tool call is counted in a work card's heading.
type workKind struct {
	key       string
	one, many string
	// distinct counts different targets (files) rather than calls.
	distinct bool
}

// workKinds are the verbs DescribeActivity says, by the kind they are counted as. A verb not
// here is a tool known by its name only, counted as a tool.
var workKinds = map[string]workKind{
	"Reading":             {key: "read", one: "read 1 file", many: "read %d files", distinct: true},
	"Editing":             {key: "edit", one: "edited 1 file", many: "edited %d files", distinct: true},
	"Writing":             {key: "write", one: "wrote 1 file", many: "wrote %d files", distinct: true},
	"Running":             {key: "run", one: "ran 1 command", many: "ran %d commands"},
	"Searching for":       {key: "search", one: "ran 1 search", many: "ran %d searches"},
	"Finding":             {key: "search", one: "ran 1 search", many: "ran %d searches"},
	"Listing":             {key: "list", one: "listed 1 directory", many: "listed %d directories"},
	"Fetching":            {key: "fetch", one: "fetched 1 page", many: "fetched %d pages"},
	"Delegating":          {key: "delegate", one: "delegated 1 task", many: "delegated %d tasks"},
	"Loading skill":       {key: "skill", one: "loaded 1 skill", many: "loaded %d skills"},
	conductor.VerbBrowser: {key: "browser", one: "took 1 browser action", many: "took %d browser actions"},
}

// otherTool is how a tool known only by its name is counted.
var otherTool = workKind{key: "tool", one: "used 1 tool", many: "used %d tools"}

// PostActivity implements conductor.ActivityPoster: a tool call joins or starts a card, and
// a thought becomes the plan's title.
func (s *Source) PostActivity(ctx context.Context, ref string, out conductor.Outbound) error {
	desc, ok := conductor.DescribeActivity(out.Text)
	if !ok {
		return nil
	}
	return s.withSteps(ctx, ref, func(st *turnSteps) {
		if desc.Thought {
			st.thought = conductor.Clip(desc.Target, maxStepTitleRunes)
			return
		}
		st.addTool(desc)
	})
}

// addProgress puts a progress line into the steps message. It reports false for a progress
// post that is not a turn's progress line: the notices the conductor posts as progress ("no
// artifact named …") carry no ⏳ and are said as messages, because somebody has to read them.
func (s *Source) addProgress(ctx context.Context, ref, text string) (bool, error) {
	body, ok := strings.CutPrefix(text, conductor.ProgressPrefix)
	body = strings.TrimSpace(body)
	if !ok || body == "" {
		return false, nil
	}
	c := card{title: conductor.Clip(conductor.FirstLine(body), maxStepTitleRunes)}
	if body != c.title {
		c.details = conductor.Clip(body, maxStepDetailRunes)
	}
	return true, s.withSteps(ctx, ref, func(st *turnSteps) { st.add(c) })
}

// withSteps changes the turn's steps message and shows the change, posting the message once
// it has a card, and editing it no oftener than Source.stepsEvery.
func (s *Source) withSteps(ctx context.Context, ref string, change func(*turnSteps)) error {
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return err
	}
	// A step means the turn is working: back from waiting on a question, or long enough
	// that Slack needs telling again.
	s.resumeSession(ctx, ref)
	st := s.stepsFor(ref, channel, thread)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.gone {
		return nil
	}
	change(st)
	if len(st.cards) == 0 {
		// Only a thought so far: a plan with no tasks is nothing to post.
		return nil
	}
	st.dirty = true
	if wait := s.stepsEvery - time.Since(st.lastEdit); wait > 0 && st.ts != "" {
		if st.timer == nil {
			st.timer = time.AfterFunc(wait, func() { s.flushLater(st) })
		}
		return nil
	}
	return s.flushSteps(ctx, st)
}

// stepsFor is the turn's open steps message, a new one when it has none or its last one has
// ended.
func (s *Source) stepsFor(ref, channel, thread string) *turnSteps {
	s.stepsMu.Lock()
	defer s.stepsMu.Unlock()
	if st, ok := s.steps[ref]; ok {
		st.mu.Lock()
		ended := st.ended
		st.mu.Unlock()
		if !ended {
			return st
		}
	}
	now := time.Now()
	for key, old := range s.steps {
		if now.Sub(old.started) > stepsTTL {
			old.mu.Lock()
			old.stop()
			old.mu.Unlock()
			delete(s.steps, key)
		}
	}
	st := &turnSteps{channel: channel, thread: thread, started: now}
	if s.steps == nil {
		s.steps = map[string]*turnSteps{}
	}
	s.steps[ref] = st
	return st
}

// endSteps gives the turn's open steps message its last title and says it now, before
// whatever the turn says next is posted under it. forget drops it altogether: the turn is
// over.
func (s *Source) endSteps(ctx context.Context, ref string, failed, forget bool) {
	s.stepsMu.Lock()
	st, ok := s.steps[ref]
	if ok && forget {
		delete(s.steps, ref)
	}
	s.stepsMu.Unlock()
	if !ok {
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if forget {
		defer st.stop()
	}
	if st.ended || st.gone {
		return
	}
	st.ended = true
	if st.ts == "" {
		// Nothing was ever posted (a turn that only thought): there is nothing to finish.
		return
	}
	verb := "Worked for "
	if failed {
		verb = "Stopped after "
	}
	st.final = verb + duration(time.Since(st.started)) + " · " + plural(st.next, "step")
	st.dirty = true
	if err := s.flushSteps(ctx, st); err != nil {
		s.logger.WarnContext(ctx, "finishing the steps message failed", "ref", ref, "error", err)
	}
}

// flushLater is the deferred edit Source.stepsEvery held back.
func (s *Source) flushLater(st *turnSteps) {
	ctx, cancel := context.WithTimeout(context.Background(), stepsFlushTimeout)
	defer cancel()
	st.mu.Lock()
	defer st.mu.Unlock()
	st.timer = nil
	if err := s.flushSteps(ctx, st); err != nil {
		s.logger.WarnContext(ctx, "updating the steps message failed", "channel", st.channel, "error", err)
	}
}

// flushSteps posts or edits the message to show the steps so far. st.mu is held.
func (s *Source) flushSteps(ctx context.Context, st *turnSteps) error {
	if !st.dirty || st.gone {
		return nil
	}
	st.dirty = false
	st.lastEdit = time.Now()
	st.stop()
	title := st.title()
	opts := []slack.MsgOption{
		// The fallback text is what a notification and a screen reader say, and what a
		// transcript read reads: the ⏳ is what marks it as scaffolding there (isNoise).
		slack.MsgOptionText(conductor.ProgressPrefix+title, false),
		slack.MsgOptionBlocks(st.plan(title)),
	}
	if st.ts == "" {
		ts, err := s.write(ctx, func() (string, error) {
			_, ts, err := s.api.PostMessageContext(ctx, st.channel, append(opts, slack.MsgOptionTS(st.thread))...)
			return ts, err
		})
		if err != nil {
			return fmt.Errorf("slack: post the steps to %s/%s: %w", st.channel, st.thread, err)
		}
		st.ts = ts
		s.posted(st.channel, st.thread)
		return nil
	}
	_, err := s.write(ctx, func() (string, error) {
		_, ts, _, err := s.api.UpdateMessageContext(ctx, st.channel, st.ts, opts...)
		return ts, err
	})
	if err != nil {
		if isGone(err) {
			st.gone = true
		}
		return fmt.Errorf("slack: edit the steps %s in %s: %w", st.ts, st.channel, err)
	}
	return nil
}

// isGone reports whether Slack will never take an edit of this message again.
func isGone(err error) bool {
	var resp slack.SlackErrorResponse
	if !errors.As(err, &resp) {
		return false
	}
	switch resp.Err {
	case "message_not_found", "cant_update_message", "edit_window_closed":
		return true
	}
	return false
}

// addTool puts one tool call on the newest card when that card is a stretch of work, and on
// a new one when the newest is a progress line (or there is none). A failed call stays in its
// stretch and is counted in its heading: a turn that recovers from a failed command has not
// failed, and an error mark on the card would say it had.
func (st *turnSteps) addTool(desc conductor.ActivityStep) {
	if n := len(st.cards); n == 0 || !st.cards[n-1].work {
		st.add(card{work: true})
	}
	st.cards[len(st.cards)-1].note(desc)
}

// add puts one new card at the end, folding the oldest into the earlier count when there
// are more than a message shows.
func (st *turnSteps) add(c card) {
	st.next++
	c.id = fmt.Sprintf("s%d", st.next)
	st.cards = append(st.cards, c)
	shown := maxShownSteps
	if st.earlier > 0 || len(st.cards) > maxShownSteps {
		// One place goes to the "earlier steps" card.
		shown--
	}
	for len(st.cards) > shown {
		st.earlier++
		st.cards = st.cards[1:]
	}
}

// note counts one tool call into a stretch of work.
func (c *card) note(desc conductor.ActivityStep) {
	kind, ok := workKinds[desc.Verb]
	if !ok {
		kind = otherTool
	}
	if c.calls == nil {
		c.calls = map[string]int{}
		c.files = map[string]map[string]bool{}
	}
	if c.calls[kind.key] == 0 {
		c.kinds = append(c.kinds, kind.key)
	}
	c.calls[kind.key]++
	if kind.distinct && desc.Target != "" {
		if c.files[kind.key] == nil {
			c.files[kind.key] = map[string]bool{}
		}
		c.files[kind.key][desc.Target] = true
	}
	line := desc.Line()
	if desc.Failed {
		c.failed++
		line += " (failed)"
	}
	c.recent = append(c.recent, conductor.Clip(line, maxStepTitleRunes))
	if len(c.recent) > maxStepTargets {
		c.recent = c.recent[len(c.recent)-maxStepTargets:]
	}
}

// kindByKey is the workKind a counted key stands for.
func kindByKey(key string) workKind {
	for _, k := range workKinds {
		if k.key == key {
			return k
		}
	}
	return otherTool
}

// heading is the card's title: a progress line's own, or what a stretch of work did — "Read 6
// files, ran 4 commands, ran 2 searches (1 failed)".
func (c card) heading() string {
	if !c.work {
		return c.title
	}
	parts := make([]string, 0, len(c.kinds))
	for _, key := range c.kinds {
		kind := kindByKey(key)
		n := c.calls[key]
		if kind.distinct && len(c.files[key]) > 0 {
			n = len(c.files[key])
		}
		if n == 1 {
			parts = append(parts, kind.one)
		} else {
			parts = append(parts, fmt.Sprintf(kind.many, n))
		}
	}
	line := strings.Join(parts, ", ")
	if c.failed > 0 {
		line += fmt.Sprintf(" (%d failed)", c.failed)
	}
	if line != "" {
		r := []rune(line)
		line = strings.ToUpper(string(r[0])) + string(r[1:])
	}
	return conductor.Clip(line, maxStepTitleRunes)
}

// detail is what opens under the card: a progress line's full text, or a stretch's newest
// calls, one a line.
func (c card) detail() string {
	if !c.work {
		return c.details
	}
	return strings.Join(c.recent, "\n")
}

// title is the plan's title: what the turn came to once it has ended, the latest thought
// while it works.
func (st *turnSteps) title() string {
	switch {
	case st.final != "":
		return st.final
	case st.thought != "":
		return st.thought
	default:
		return stepsWorking
	}
}

// plan is the message's one block.
func (st *turnSteps) plan(title string) slack.Block {
	tasks := make([]*slack.TaskCardBlock, 0, len(st.cards)+1)
	if st.earlier > 0 {
		tasks = append(tasks, slack.NewTaskCardBlock("earlier", plural(st.earlier, "earlier step")).
			WithStatus(slack.TaskCardStatusComplete))
	}
	// While the turn works its newest card is in progress. A tool call is reported once it
	// has finished, but the turn has not: with every card complete Slack draws the plan as
	// done, a checkmark beside "Working on it" while the turn is still going. Once the
	// message has ended (final), every card is what it came to.
	working := st.final == ""
	for i, c := range st.cards {
		status := slack.TaskCardStatusComplete
		if working && i == len(st.cards)-1 {
			status = slack.TaskCardStatusInProgress
		}
		task := slack.NewTaskCardBlock(c.id, c.heading()).WithStatus(status)
		if d := c.detail(); d != "" {
			// rich_text is literal: nothing in it is read as markup or a mention, which is
			// what a task's own words need.
			task.WithDetails(slack.NewRichTextBlock("", slack.NewRichTextSection(
				slack.NewRichTextSectionTextElement(d, nil))))
		}
		tasks = append(tasks, task)
	}
	// One block_id for every edit: Slack keeps a plan somebody expanded open across an edit
	// only when its block_id is the same, and a new one (or none, which Slack fills in)
	// collapses it under them every time a step lands. Tried in a real client.
	return slack.NewPlanBlock(title, slack.PlanBlockOptionBlockID(stepsBlockID)).WithTasks(tasks...)
}

// stop cancels a deferred edit. st.mu is held.
func (st *turnSteps) stop() {
	if st.timer != nil {
		st.timer.Stop()
		st.timer = nil
	}
}

// plural is "1 step", "143 steps".
func plural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

// duration is how long a turn took, said the way a person would: "42s", "3m 5s", "1h 12m".
func duration(d time.Duration) string {
	d = d.Round(time.Second)
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%dm %ds", int(d.Minutes()), int(d.Seconds())%60)
	default:
		return fmt.Sprintf("%dh %dm", int(d.Hours()), int(d.Minutes())%60)
	}
}

// thinking sets or clears the thread's "is thinking…" status: Slack's own line under the
// thread, not a message, so it adds nothing to the conversation. Slack clears it by itself
// when the bot next posts there, so it covers the wait before the first step or the answer,
// and it is only cleared here for a turn that ended without posting anything. It is best
// effort: a refusal turns it off for good rather than costing every turn a call.
func (s *Source) thinking(ctx context.Context, ref string, on bool) {
	if s.statusOff.Load() {
		return
	}
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return
	}
	key := channel + "/" + thread
	s.stepsMu.Lock()
	showing := s.thinkingIn[key]
	if on {
		if s.thinkingIn == nil {
			s.thinkingIn = map[string]bool{}
		}
		s.thinkingIn[key] = true
	} else {
		delete(s.thinkingIn, key)
	}
	s.stepsMu.Unlock()
	if !on && !showing {
		return
	}
	status := ""
	if on {
		status = "is thinking…"
	}
	_, err = s.write(ctx, func() (string, error) {
		return "", s.api.SetAssistantThreadsStatusContext(ctx, slack.AssistantThreadsSetStatusParameters{
			ChannelID: channel, ThreadTS: thread, Status: status,
		})
	})
	var resp slack.SlackErrorResponse
	if errors.As(err, &resp) {
		s.statusOff.Store(true)
		s.logger.InfoContext(ctx, "slack refused the thinking status; not setting it again", "error", resp.Err)
	}
}

// posted notes that the bot said something in a thread, which clears its status on Slack's
// side.
func (s *Source) posted(channel, thread string) {
	s.stepsMu.Lock()
	delete(s.thinkingIn, channel+"/"+thread)
	s.stepsMu.Unlock()
}
