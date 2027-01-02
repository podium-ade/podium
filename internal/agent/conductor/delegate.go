package conductor

// Delegation: the task a host turn asks for when the work needs a container.
//
// A host turn runs in this process with no container around it and a deliberately short
// tool list (host.go). Everything it cannot do itself — a repository, a Docker daemon, a
// browser, anything that touches a disk — it delegates, and this is the half of that which
// lives in the conductor: mint a turn a token, take a playbook name and an instruction from
// it, start an ordinary Podium task, and then own that task.
//
// Owning it is the part worth reading. A turn is one exchange and a delegated task can run
// for hours, so the task outlives the turn that asked for it. Everything below is arranged
// so the CONVERSATION owns the work rather than the turn: the task's progress and its answer
// are relayed into the chat as they arrive, the row in the delegations table survives this
// process dying, and the recovery pass picks up every delegation that was still running.
// A turn that has already finished is not needed for any of that — it is only what asked.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/podium-ade/podium/internal/agent/mcp"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// The reasons a delegation call is refused. The API layer maps them onto Connect codes and
// nothing else in this package interprets them.
var (
	// ErrNoTurn means the token names no live turn: it was never minted, or the turn it
	// belonged to has ended. Both are "you are not a turn I am talking to".
	ErrNoTurn = errors.New("conductor: no turn is running under that token")
	// ErrPlaybookNotOffered means the name is not one this turn's brief listed. A turn may
	// only delegate to the playbooks it was shown, so a name cannot be reached by guessing.
	ErrPlaybookNotOffered = errors.New("conductor: that playbook was not offered to this turn")
	// ErrDelegationNotFound covers both "no such delegation" and "not this conversation's",
	// which are the same answer on purpose: one turn may not learn about another
	// conversation's work by probing ids. In-flight work of THIS conversation is visible,
	// including from an earlier turn — a follow-up has to be able to inject into it.
	ErrDelegationNotFound = errors.New("conductor: no such delegation for this conversation")
	// ErrDelegationOver means the delegation is already terminal, so there is nothing to
	// cancel.
	ErrDelegationOver = errors.New("conductor: that delegation has already finished")
	// ErrDelegationFailed means the task ended before a node took it — a secret that is not
	// set, say. The message carries the reason in words a person can be told.
	ErrDelegationFailed = errors.New("conductor: the delegated task failed before it started")
	// ErrNoPreview means the delegation's task left no preview up to release.
	ErrNoPreview = errors.New("conductor: that delegation has no preview to release")
	// ErrWorkspaceBusy means a task that writes this pull request's workspace is still
	// working in it. The message says which, so a turn can inject into it instead.
	ErrWorkspaceBusy = errors.New("conductor: another task is working in this pull request's workspace")
	// ErrNoDelegation means this conductor cannot delegate at all, because it has no host
	// runtime and therefore no host turns to delegate from.
	ErrNoDelegation = errors.New("conductor: this conductor runs no host turns, so nothing can delegate")
)

// PersonFacingError is a refusal written for the person who asked, in plain words with the
// one thing they can do. Whoever relays it shows Message as it is, adding nothing: the
// assistant is told so when a delegation returns one, and a playbook's own turn posts it.
// Detail is the technical account, for the operator's log; the error logs as Detail.
//
// It is an ErrDelegationFailed: the delegated task it stops never starts.
type PersonFacingError struct {
	Message string
	Detail  string
}

func (e *PersonFacingError) Error() string { return e.Message }

// Is makes a delegation stopped by a PersonFacingError an ErrDelegationFailed.
func (e *PersonFacingError) Is(target error) bool { return target == ErrDelegationFailed }

// LogValue is what a log line records for it: the technical account, not the person's words.
func (e *PersonFacingError) LogValue() slog.Value {
	if e.Detail == "" {
		return slog.StringValue(e.Message)
	}
	return slog.StringValue(e.Detail)
}

// turnTokenBytes is the size of a turn token. It is a bearer for one conversation, so it is
// a full-strength random string rather than an id: 32 bytes, hex, from crypto/rand.
const turnTokenBytes = 32

// turnGrant is what one turn token stands for: which turn, which conversation its work is
// announced in, and the exact set of playbooks that turn was offered.
//
// The playbook list is an ALLOW-LIST, not a hint. It is built from the same profile snapshot
// the turn's brief was built from, so what the model was shown and what it may ask for
// cannot drift apart between the fork and the call.
type turnGrant struct {
	turnID    string
	sessionID string
	ref       string
	src       Source
	playbooks []string
	// login is the Podium person who started the turn, resolved on any surface. A delegated
	// task's personal secrets and MCP servers are theirs. Empty for a turn nobody in Podium
	// started.
	login string
	// requester is who the turn is for, as what it writes as the organization names them
	// (onbehalf.go): set for somebody who is not a Podium person too. Zero for a routine's.
	requester requester
}

// mintTurnToken issues a token for one assistant turn. It lives until revokeTurnToken, which
// the turn calls when it ends — a turn's authority does not outlive the turn.
//
// With a mint secret the token is SIGNED (turntoken.go): this process still remembers it, and
// another conductor, or this one after a restart, can verify it too and check the turn is still
// running. Without one it is 32 random bytes this process alone knows.
func (c *Conductor) mintTurnToken(g turnGrant) (string, error) {
	raw := make([]byte, turnTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("conductor: minting a turn token failed: %w", err)
	}
	token := hex.EncodeToString(raw)
	if c.mintSecret != "" {
		token = c.signTurnToken(token, g)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turnTokens == nil {
		c.turnTokens = map[string]turnGrant{}
	}
	c.turnTokens[token] = g
	return token, nil
}

// PullRequestMCPName is the name a host turn on a pull request knows the conductor's
// read-only pull-request MCP server by.
const PullRequestMCPName = mcp.ReservedPullRequest

// TurnPullRequest is the pull request a live turn token's conversation is, as its source key.
// False for a token that names no live turn, and for a turn that is not on a pull request.
func (c *Conductor) TurnPullRequest(ctx context.Context, token string) (string, bool) {
	g, ok := c.grantFor(ctx, token)
	if !ok {
		return "", false
	}
	sess, err := c.store.GetSession(ctx, g.sessionID)
	if err != nil || sess.SourceKind != SourceGitHub {
		return "", false
	}
	return sess.SourceKey, true
}

func (c *Conductor) revokeTurnToken(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.turnTokens, token)
}

// grantFor is what a token may do. A token this process minted and has not revoked is
// answered from memory. Any other is answered only if it is signed by this deployment and its
// turn is still running — which is how a turn survives a restart of the conductor that started
// it, and how a second conductor serves a turn the first one started. The turn's own status is
// the revocation list: a finished turn's token is refused everywhere at once.
func (c *Conductor) grantFor(ctx context.Context, token string) (turnGrant, bool) {
	c.mu.Lock()
	g, ok := c.turnTokens[token]
	c.mu.Unlock()
	if ok {
		return g, true
	}
	return c.verifyTurnToken(ctx, token)
}

// DelegablePlaybooks is the menu a host turn is shown, and therefore the only playbooks it
// may delegate to.
//
// EVERY playbook in the profile is on it, including the one the conversation itself is
// running. An operator writing a playbook is the decision about what may run, and a second
// list here would only be a way for the two to disagree. Nor is the conversation's own
// playbook a loop: running it as a task is a container with a repository and a shell, which
// is exactly the thing a host turn cannot do itself and the reason delegation exists.
func (c *Conductor) DelegablePlaybooks() []DelegablePlaybook {
	profile := c.profiles.Current()
	out := make([]DelegablePlaybook, 0, len(profile.Playbooks))
	for _, name := range profile.PlaybookNames() {
		p := profile.Playbooks[name]
		out = append(out, DelegablePlaybook{
			Name:    name,
			Summary: playbookSummary(p),
			Docker:  p.Docker,
			Browser: p.Browser,
			Desktop: p.Desktop,
			Repos:   repoNames(p),
			Preview: p.Expose != nil,
			GitHub:  p.Reviews(),
		})
	}
	return out
}

// menuFor is the playbooks a turn from src may delegate to. Every playbook, except on a pull
// request: anybody the GitHub triggers allow can comment there, so it is offered the playbook
// that reviews its repository, and a playbook naming github_requires only when the speaker's
// role meets it and it works in the same first repository as that review playbook. No other
// review playbook is on it, so GitHub on an entry there means this pull request's review.
func (c *Conductor) menuFor(src Source, sourceKey, role string) []DelegablePlaybook {
	all := c.DelegablePlaybooks()
	if src == nil || src.Kind() != SourceGitHub {
		return all
	}
	profile := c.profiles.Current()
	playbooks := profile.Playbooks
	review := profile.GitHubPlaybookFor(pullRequestRepo(sourceKey))
	out := make([]DelegablePlaybook, 0, len(all))
	for _, p := range all {
		switch {
		case p.Name == review:
			out = append(out, p)
		case p.GitHub:
			// Another repository's review playbook.
		case profiles.GitHubRoleAtLeast(role, playbooks[p.Name].GitHubRequires) &&
			(review == "" || profiles.FirstRepoURL(playbooks[p.Name]) == profiles.FirstRepoURL(playbooks[review])):
			out = append(out, p)
		}
	}
	return out
}

// DelegablePlaybook is one entry on that menu, as the brief carries it. It says what the
// playbook can reach rather than describing it: a model choosing between playbooks needs to
// know which one has a Docker daemon and which one has the repository checked out.
type DelegablePlaybook struct {
	Name    string `json:"name"`
	Summary string `json:"summary,omitempty"`
	Docker  bool   `json:"docker,omitempty"`
	Browser bool   `json:"browser,omitempty"`
	// Desktop says the task runs on a desktop the person watches live in the chat.
	Desktop bool     `json:"desktop,omitempty"`
	Repos   []string `json:"repos,omitempty"`
	// Preview says the task stays up afterwards with its ports published for people.
	Preview bool `json:"preview,omitempty"`
	// GitHub says this is a playbook that reviews pull requests. On a pull request's menu it
	// is the one for that repository, and only its answer becomes the review there.
	GitHub bool `json:"github,omitempty"`
}

// playbookSummary is the one line a menu entry carries. A playbook has no description field,
// so this is derived from what it actually is: the first line of its system prompt is what
// the operator wrote about the job, and it is the best short answer available.
func playbookSummary(p profiles.Playbook) string {
	return firstLine(p.SystemPrompt, maxSummaryRunes)
}

// maxSummaryRunes bounds a menu entry. A whole system prompt is kilobytes and the brief has
// a hard cap, so what goes in the menu is a sentence.
const maxSummaryRunes = 160

func repoNames(p profiles.Playbook) []string {
	if len(p.Repos) == 0 {
		return nil
	}
	out := make([]string, 0, len(p.Repos))
	for _, r := range p.Repos {
		out = append(out, r.Name)
	}
	return out
}

// DelegateOptions is what a delegation asks of its task beyond the playbook and the words.
type DelegateOptions struct {
	// ReadOnly starts the task on the conversation's workspace and keeps nothing it changes.
	ReadOnly bool
	// Wait queues behind a pull request's writing task that is still working, where a
	// delegation would otherwise be refused. It is for what the conductor starts itself: a
	// review of commits a task just pushed arrives while that task is still finishing.
	Wait bool
}

// Delegate starts a task for the conversation the token belongs to and returns once the task
// has left the queue, or after delegateSettle. A task that fails before leaving it is the
// turn's error. Nothing else waits for the task: it is followed in the background, and a
// turn asks GetDelegation for where it got to.
func (c *Conductor) Delegate(
	ctx context.Context, token, playbookName, instruction string, opts DelegateOptions,
) (store.Delegation, error) {
	g, ok := c.grantFor(ctx, token)
	if !ok {
		return store.Delegation{}, ErrNoTurn
	}
	if instruction == "" {
		return store.Delegation{}, errors.New("conductor: a delegation needs an instruction")
	}
	if !containsString(g.playbooks, playbookName) {
		return store.Delegation{}, fmt.Errorf("%w: %q; this turn was offered %v",
			ErrPlaybookNotOffered, playbookName, g.playbooks)
	}
	if err := c.checkRoutineDelegations(ctx, g); err != nil {
		return store.Delegation{}, err
	}
	return c.delegate(ctx, g, playbookName, instruction, opts)
}

// A scheduled routine run delegates at most MaxRoutineDelegationsPerRun tasks, and a routine has
// at most MaxRoutineConcurrentDelegations running at once, across its runs: nobody is watching
// a routine, so a run that loops on "delegate another" must stop on its own.
const (
	MaxRoutineDelegationsPerRun     = 3
	MaxRoutineConcurrentDelegations = 3
)

// ErrRoutineDelegationCap is a routine run that has started as many tasks as it may.
var ErrRoutineDelegationCap = errors.New("conductor: this routine has started as many tasks as it may")

// checkRoutineDelegations refuses a delegation from a scheduled run past either cap. A person's
// own message in a routine's chat is not a run and is not capped here.
func (c *Conductor) checkRoutineDelegations(ctx context.Context, g turnGrant) error {
	c.mu.Lock()
	rt := c.routineTurns[g.turnID]
	c.mu.Unlock()
	if rt == nil || c.store == nil {
		return nil
	}
	mine, err := c.store.DelegationsForTurn(ctx, g.turnID)
	if err != nil {
		return err
	}
	if len(mine) >= MaxRoutineDelegationsPerRun {
		return fmt.Errorf("%w: a routine run starts at most %d; list the rest in your answer and the next run "+
			"can take them", ErrRoutineDelegationCap, MaxRoutineDelegationsPerRun)
	}
	running, err := c.store.RunningDelegationsForSession(ctx, g.sessionID)
	if err != nil {
		return err
	}
	if len(running) >= MaxRoutineConcurrentDelegations {
		return fmt.Errorf("%w: %d of its tasks are still running, the most a routine may have at once; "+
			"leave the rest for a later run", ErrRoutineDelegationCap, len(running))
	}
	return nil
}

// delegate starts playbookName for the conversation g names. Delegate has already checked
// the token and the menu. acceptAutomatic has no token: it is the conductor's own decision.
//
// A pull request has one workspace snapshot and a task that writes it replaces it when it
// exits, so one writing task at a time works in it. One that is still working refuses the
// next with ErrWorkspaceBusy. One that has answered and is only waiting for a follow-up is
// released, and the new task starts once that one has stored its snapshot: the row is
// returned at once, without a task, and the task follows in the background.
func (c *Conductor) delegate(
	ctx context.Context, g turnGrant, playbookName, instruction string, opts DelegateOptions,
) (store.Delegation, error) {
	profile := c.profiles.Current()
	playbook, ok := profile.Playbooks[playbookName]
	if !ok {
		// The menu was built from a profile snapshot and this is a later one: a playbook
		// deleted in the web UI between the fork and the call.
		return store.Delegation{}, fmt.Errorf("%w: %q no longer exists", ErrPlaybookNotOffered, playbookName)
	}
	sess, err := c.store.GetSession(ctx, g.sessionID)
	if err != nil {
		return store.Delegation{}, fmt.Errorf("conductor: the delegating turn has no session: %w", err)
	}

	// The playbook's own backend, model and effort. A delegated task carries no override:
	// the turn that asked for it may itself be running on a model somebody picked in the
	// chat, and that choice is about the conversation, not about how a container should
	// build and test.
	//
	// Resolved ONCE, here, and used for the row and for the task: two resolutions a profile
	// reload apart would credit the spend to a model the task did not run on.
	choice := profile.Resolve(playbook, profiles.Override{})

	// The claim and the row are one step: a second delegation that looked before this row
	// existed would find the workspace free as well.
	// Every writer is queued, not only a pull request's: two writers of one workspace each
	// store over what the other did. A read-only task restores and stores nothing.
	guarded := !opts.ReadOnly
	c.workspaceMu.Lock()
	ahead := 0
	if guarded {
		writers, err := c.writersAhead(ctx, sess, playbookName, "")
		if err != nil {
			c.workspaceMu.Unlock()
			return store.Delegation{}, err
		}
		if busy := c.stillWorking(writers); busy != nil && !opts.Wait {
			c.workspaceMu.Unlock()
			return store.Delegation{}, fmt.Errorf("%w: the `%s` task (%s) is still working in it. "+
				"Inject into that task, or wait for its answer", ErrWorkspaceBusy, busy.Playbook, busy.ID)
		}
		ahead = len(writers)
	}
	// The row first, and before the task: a task the control plane accepts must never be
	// one this database has never heard of, because the row is what makes it owned.
	dlg, err := c.store.CreateDelegation(ctx, store.NewDelegation{
		SessionID:   g.sessionID,
		TurnID:      g.turnID,
		TriggerRef:  g.ref,
		Playbook:    playbookName,
		Instruction: instruction,
		Backend: store.Backend{
			Agent:    choice.Agent,
			Model:    choice.Model,
			Effort:   choice.Effort,
			Provider: c.providerFor(choice.Agent, "").ID,
		},
		ReadOnly: opts.ReadOnly,
	})
	c.workspaceMu.Unlock()
	if err != nil {
		return store.Delegation{}, err
	}

	if ahead == 0 {
		return c.launch(ctx, g, sess, playbook, dlg, choice, opts)
	}
	c.logger.InfoContext(ctx, "a delegation waits for its workspace",
		"delegation_id", dlg.ID, "session_id", sess.ID, "playbook", playbookName, "ahead", ahead)
	// Queued is handed over: the work is the task's from here, whenever it starts.
	c.handedOver(ctx, g.src, g.ref, dlg.ID, false)
	c.wg.Add(1)
	go func() {
		defer c.wg.Done()
		bg := c.background()
		limit := releaseWait
		if opts.Wait {
			limit = queueWait
		}
		if err := c.awaitWorkspace(bg, sess, playbookName, dlg.ID, limit); err != nil {
			c.logger.ErrorContext(bg, "the delegation waiting for its workspace did not start",
				"delegation_id", dlg.ID, "error", err)
			if ferr := c.finishDelegation(bg, dlg, store.TurnFailed, "", nil, nil); ferr != nil {
				c.logger.ErrorContext(bg, "recording a delegation that never started failed",
					"delegation_id", dlg.ID, "error", ferr)
			}
			c.post(bg, g.src, g.ref, Outbound{Type: OutFailure, Speaker: Speaker{Playbook: playbookName},
				Text: fmt.Sprintf("The `%s` task could not start: the task before it never let go of its workspace.", playbookName)})
			c.handoverEnded(bg, g.src, g.ref, dlg.ID, true)
			return
		}
		if _, err := c.launch(bg, g, sess, playbook, dlg, choice, opts); err != nil {
			c.logger.WarnContext(bg, "starting a delegation that waited for its workspace failed",
				"delegation_id", dlg.ID, "error", err)
			text := fmt.Sprintf("The `%s` task could not start.", playbookName)
			if pfe := (*PersonFacingError)(nil); errors.As(err, &pfe) {
				text = pfe.Message
			}
			c.post(bg, g.src, g.ref, Outbound{Type: OutFailure, Speaker: Speaker{Playbook: playbookName}, Text: text})
			c.handoverEnded(bg, g.src, g.ref, dlg.ID, true)
		}
	}()
	return dlg, nil
}

// launch starts dlg's task, which the row already names, and follows it.
func (c *Conductor) launch(
	ctx context.Context, g turnGrant, sess store.Session, playbook profiles.Playbook,
	dlg store.Delegation, choice profiles.Choice, opts DelegateOptions,
) (store.Delegation, error) {
	playbookName := playbook.Name
	task, byline, err := c.startDelegatedTask(ctx, g, sess, playbook, dlg, choice, opts)
	if err != nil {
		if ferr := c.finishDelegation(ctx, dlg, store.TurnFailed, "", nil, nil); ferr != nil {
			c.logger.ErrorContext(ctx, "recording a delegation that never started failed",
				"delegation_id", dlg.ID, "error", ferr)
		}
		return store.Delegation{}, err
	}
	dlg.TaskID = task.GetId()
	if err := c.store.SetDelegationTask(ctx, dlg.ID, dlg.TaskID); err != nil {
		// The task is running and the row does not know its id, which the recovery pass
		// would read as a delegation that never started. Say so loudly; the turn still gets
		// its answer through the live run below.
		c.logger.ErrorContext(ctx, "binding a delegation to its task failed",
			"delegation_id", dlg.ID, "task_id", dlg.TaskID, "error", err)
	}
	// An open chat shows the task working from here, whether or not the turn that asked is
	// still running (an automatic review's turn ends as soon as it hands the work over).
	c.delegationChanged(ctx, dlg.SessionID)
	c.logger.InfoContext(ctx, "delegated a task", "delegation_id", dlg.ID, "turn_id", g.turnID,
		"session_id", g.sessionID, "playbook", playbookName, "task_id", dlg.TaskID)

	// The control plane fails a task at placement for what it can check there within
	// milliseconds of accepting it. Answering "running" to that sent the assistant on to
	// promise results while the failure was already in the conversation above its words.
	if failed := c.failedAtPlacement(ctx, dlg.TaskID); failed != nil {
		result := classify(failed, playbook.Timeout.Std())
		c.logger.WarnContext(ctx, "a delegated task failed before it started", "delegation_id", dlg.ID,
			"task_id", dlg.TaskID, "status", failed.GetStatus().String(), "failure_reason", failed.GetFailureReason())
		c.dropGitCapability(ctx, dlg.ID, playbook)
		if err := c.finishDelegation(ctx, dlg, result.Status, "", nil, nil); err != nil {
			c.logger.ErrorContext(ctx, "recording a delegation that failed at once failed",
				"delegation_id", dlg.ID, "error", err)
		}
		c.metrics.Delegations.WithLabelValues(playbookName, result.Status).Inc()
		return store.Delegation{}, fmt.Errorf("%w: %s", ErrDelegationFailed, result.Post)
	}

	// Started: what follows under the turn's ref is this task's. A delegation that failed to
	// start returned above and is not handed over, so the turn's own words about it are said.
	c.handedOver(ctx, g.src, g.ref, dlg.ID, false)

	// HELD, not said. See holdAnnouncement.
	c.holdAnnouncement(announcement{
		dlgID:  dlg.ID,
		turnID: g.turnID,
		src:    g.src,
		ref:    g.ref,
		taskID: dlg.TaskID,
		text: fmt.Sprintf("Working on this in a `%s` task: %s",
			playbookName, firstLine(dlg.Instruction, maxAnnouncedRunes)),
		speaker: Speaker{Playbook: playbookName},
	})

	c.followDelegation(ctx, g.src, dlg, playbook, 0, byline)
	return dlg, nil
}

// writersAhead is the conversation's running delegations that write the workspace playbook
// writes, recorded before self — all of them when self is "". A delegation waits only for the
// ones ahead of it, so two waiting delegations queue rather than wait for each other.
//
// A workspace is a conversation's and a playbook's, so writers of other playbooks are not in
// the way — except on a pull request, where every writer pushes to the same branch and one
// at a time changes it.
func (c *Conductor) writersAhead(ctx context.Context, sess store.Session, playbook, self string) ([]store.Delegation, error) {
	rows, err := c.store.RunningDelegationsForSession(ctx, sess.ID)
	if err != nil {
		return nil, fmt.Errorf("conductor: reading what is running in this conversation: %w", err)
	}
	everyWriter := sess.SourceKind == SourceGitHub
	var out []store.Delegation
	for _, d := range rows {
		if d.ID == self {
			break
		}
		if !d.ReadOnly && (everyWriter || d.Playbook == playbook) {
			out = append(out, d)
		}
	}
	return out, nil
}

// readWorkspace is the workspace a read-only task of the conversation restores: the one its
// latest writer works in, which is what "read the code as it now is" means — a reviewer reads
// the fixer's work, not a workspace of its own nothing ever wrote. With no writer yet it is
// the playbook's own.
func (c *Conductor) readWorkspace(ctx context.Context, sess store.Session, playbook string) string {
	sessionID := sess.ID
	var latest *store.Delegation
	consider := func(rows []store.Delegation) {
		for i, d := range rows {
			if !d.ReadOnly && (latest == nil || d.CreatedAt.After(latest.CreatedAt)) {
				latest = &rows[i]
			}
		}
	}
	if rows, err := c.store.RunningDelegationsForSession(ctx, sessionID); err == nil {
		consider(rows)
	}
	if rows, err := c.store.FinishedDelegationsForSession(ctx, sessionID, time.Time{}, 50); err == nil {
		consider(rows)
	}
	if latest == nil {
		return workspaceKey(sess, playbook)
	}
	return workspaceKey(sess, latest.Playbook)
}

// stillWorking is the first writer that has not answered: a task working, or one not
// started yet. A writer that answered is only waiting for a follow-up, and can be released.
func (c *Conductor) stillWorking(writers []store.Delegation) *store.Delegation {
	for i, d := range writers {
		if c.idleRun(d.ID) == nil {
			return &writers[i]
		}
	}
	return nil
}

// idleRun is the live run of a delegation that has answered, or nil.
func (c *Conductor) idleRun(id string) *delegationRun {
	c.mu.Lock()
	run := c.liveDelegations[id]
	c.mu.Unlock()
	if run == nil || !run.answered.Load() {
		return nil
	}
	return run
}

// releaseWait bounds how long a delegation waits for a released task to store its workspace
// and exit. Storing is a tar of the volume, so it is minutes for a large one, not seconds.
// queueWait bounds a delegation queued behind a task still working, which can take as long
// as that task's playbook allows.
const (
	releaseWait = 10 * time.Minute
	queueWait   = 4 * time.Hour
)

// workspacePoll is how often a waiting delegation looks at the writers ahead of it.
var workspacePoll = time.Second

// workspaceReleaseReason is why a waiting task is cancelled when it does not stop waiting
// for another task that needs its pull request's workspace.
const workspaceReleaseReason = "released: another task needs this pull request's workspace"

// endWaitGrace is how long a released task has to stop waiting before it is cancelled. Its
// runtime exits as soon as it hears, but the task only ends once the node has stored its
// workspace, so this covers a large tar too. A runtime too old to know the signal keeps
// waiting, and the cancel frees the workspace all the same.
var endWaitGrace = 5 * time.Minute

// awaitWorkspace waits until no writer ahead of self is running. A writer that has answered
// is released; one still working is waited for until it answers. The node stores a task's
// snapshot before it reports the task exited, so a free workspace is a stored one.
func (c *Conductor) awaitWorkspace(ctx context.Context, sess store.Session, playbook, self string, limit time.Duration) error {
	deadline := time.Now().Add(limit)
	for {
		writers, err := c.writersAhead(ctx, sess, playbook, self)
		if err != nil {
			return err
		}
		if len(writers) == 0 {
			return nil
		}
		for _, d := range writers {
			run := c.idleRun(d.ID)
			switch {
			case run == nil:
			case !run.released.Load():
				run.release(ctx, workspaceReleaseReason)
			case run.releasedFor() > endWaitGrace:
				run.cancelRelease(ctx, workspaceReleaseReason)
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("%d task(s) still hold the workspace after %s", len(writers), limit)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(workspacePoll):
		}
	}
}

// delegateSettle bounds how long Delegate waits for a new task to leave the queue.
const delegateSettle = 3 * time.Second

// failedAtPlacement is the task when it ended before leaving the queue, and nil once it has
// left it, after delegateSettle, or when it cannot be read: the follower reports those.
func (c *Conductor) failedAtPlacement(ctx context.Context, taskID string) *podiumv1.Task {
	deadline := time.Now().Add(delegateSettle)
	for {
		task, err := c.podium.GetTask(ctx, taskID)
		if err != nil {
			return nil
		}
		switch task.GetStatus() {
		case podiumv1.TaskStatus_TASK_STATUS_QUEUED, podiumv1.TaskStatus_TASK_STATUS_UNSPECIFIED:
		case podiumv1.TaskStatus_TASK_STATUS_FAILED, podiumv1.TaskStatus_TASK_STATUS_CANCELLED,
			podiumv1.TaskStatus_TASK_STATUS_LOST:
			return task
		default:
			return nil
		}
		if time.Now().After(deadline) {
			return nil
		}
		select {
		case <-time.After(100 * time.Millisecond):
		case <-ctx.Done():
			return nil
		}
	}
}

// maxAnnouncedRunes bounds the echo of an instruction in the announcement. The instruction
// is a model's words and can be long; the announcement is a line or two in a conversation.
//
// Note what actually decides how much shows: firstLine stops at the first NEWLINE before
// this cap applies, so raising it only ever reveals more of the first line. A multi-paragraph
// instruction is bounded by its own first line whatever this says. It is 300 rather than a
// line's worth because the first line is usually the whole ask, and being cut mid-word two
// thirds of the way through it reads like something went wrong.
const maxAnnouncedRunes = 300

// announcement is a delegation the conversation has not been told about yet.
type announcement struct {
	dlgID  string
	turnID string
	src    Source
	ref    string
	taskID string
	text   string
	// speaker is the delegated playbook. The announcement is the first thing said about
	// its task, so a source that posts by speaker places it with the task's own words.
	speaker Speaker
}

// holdAnnouncement records that a task was started without saying so yet.
//
// It used to be said here, synchronously, inside the tool call — and it arrived BEFORE the
// assistant's own sentence about what it was doing, every time. The reason is in the
// harness: `opencode --format json` reports a tool only once it has COMPLETED (every
// tool_use event carries status `completed`; there is no pending one), so the runtime cannot
// release the text it is holding until after the tool has run. The text was in the runtime's
// hands before the tool ran and could not be published until after it. Observed as a 769ms
// inversion, which read as the container talking about work nobody had asked for yet.
//
// So the announcement waits for whichever comes first:
//
//   - the delegated task's own first word, because the announcement has to precede it — it
//     is what says which task is talking; or
//   - the end of the delegating turn, because by then the assistant has said its piece and
//     the announcement can only follow it.
//
// Held after the task exists, so the path where creation failed never holds one. A process
// that dies in between loses the line: the recovery pass resumes the delegation, and its own
// progress is what the conversation gets.
func (c *Conductor) holdAnnouncement(a announcement) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pending = append(c.pending, a)
}

// sayAnnouncement posts the held line for one delegation, if it is still held. Called before
// that task's first relayed word.
func (c *Conductor) sayAnnouncement(ctx context.Context, dlgID string) {
	c.sayHeld(ctx, func(a announcement) bool { return a.dlgID == dlgID })
}

// sayAnnouncementsFor posts whatever one turn started and never announced, in the order it
// started them. Called when that turn ends.
func (c *Conductor) sayAnnouncementsFor(ctx context.Context, turnID string) {
	c.sayHeld(ctx, func(a announcement) bool { return a.turnID == turnID })
}

// sayHeld takes the matching announcements out under the lock and posts them outside it: a
// post reaches a source, and holding the conductor's mutex across that would serialise every
// session behind one slow conversation.
func (c *Conductor) sayHeld(ctx context.Context, match func(announcement) bool) {
	for _, a := range c.takeHeld(match) {
		c.post(ctx, a.src, a.ref, Outbound{Type: OutProgress, TaskID: a.taskID, Speaker: a.speaker, Text: a.text, Handoff: true})
	}
}

// dropAnnouncement forgets the held line for a delegation that failed before saying
// anything: "Working on this" under its failure would read as work going on.
func (c *Conductor) dropAnnouncement(dlgID string) {
	c.takeHeld(func(a announcement) bool { return a.dlgID == dlgID })
}

func (c *Conductor) takeHeld(match func(announcement) bool) []announcement {
	c.mu.Lock()
	kept := c.pending[:0:0]
	var say []announcement
	for _, a := range c.pending {
		if match(a) {
			say = append(say, a)
			continue
		}
		kept = append(kept, a)
	}
	c.pending = kept
	c.mu.Unlock()
	return say
}

// startDelegatedTask builds the brief and creates the task. The brief is the ordinary one —
// the playbook's own image, tools, skills, secrets and repositories — with two deliberate
// differences: the instruction is what the turn asked for, and there is NO delegation block,
// so a delegated task cannot delegate again.
func (c *Conductor) startDelegatedTask(
	ctx context.Context, g turnGrant, sess store.Session, playbook profiles.Playbook,
	dlg store.Delegation, choice profiles.Choice, opts DelegateOptions,
) (*podiumv1.Task, Byline, error) {
	entries, err := c.turnTranscript(ctx, g.src, g.ref, sess)
	if err != nil {
		// The conversation is context, not the instruction. A task with none is a worse
		// task and a much better outcome than no task at all.
		c.logger.WarnContext(ctx, "reading the conversation for a delegated task failed; running it without history",
			"delegation_id", dlg.ID, "ref", g.ref, "error", err)
	}
	j := playbookJob(playbook)
	bundles, err := c.skillBundles(ctx, j)
	if err != nil {
		return nil, Byline{}, fmt.Errorf("conductor: the %s playbook's skills could not be prepared: %w", playbook.Name, err)
	}
	ev := InboundEvent{
		SourceKind: sess.SourceKind,
		SourceKey:  sess.SourceKey,
		Ref:        g.ref,
		Text:       dlg.Instruction,
		TS:         time.Now().UTC(),
		BriefKind:  briefKindFor(sess.SourceKind),
		Playbook:   playbook.Name,
	}
	// The DELEGATION's id as the brief's turn id: a delegated task is its own unit of work,
	// and this is what makes a task's own logs and its turn.json traceable back to the row
	// that owns it rather than to the turn that happened to ask.
	// The person this delegation's personal secrets belong to: whoever started the turn that
	// asked for it, which the turn grant carries (turnLogin). A grant with nobody on it — an
	// automatic review, a review command from outside Podium, Linear — falls back to asker,
	// which is nobody outside a web chat, so a playbook that names personal secrets fails
	// here, before a task exists.
	//
	// A routine's run never falls back: it is its owner's, or nobody's, and the chat it runs in
	// may be a Linear issue's conversation whose owner is somebody else entirely.
	login := g.login
	if login == "" && !c.isRoutineTurn(g.turnID) {
		login = c.asker(ctx, g.src, sess)
	}
	// Somebody outside Podium (a surface account and no login) runs the playbook as the
	// service account its rule names, if it names one, as runTurn does for a direct turn.
	if c.outsiderGrant(g, login) {
		runAs, err := c.outsiderRunAs(ctx, playbook.Name)
		if err != nil {
			return nil, Byline{}, fmt.Errorf("conductor: who the %s playbook runs as could not be read: %w", playbook.Name, err)
		}
		if runAs != "" {
			login = runAs
			c.auditRunAsFor(ctx, runAs, playbook.Name, sess.ID, dlg.ID, g.requester)
		}
	}
	if err := c.personalAccountsOK(ctx, login, playbook); err != nil {
		return nil, Byline{}, err
	}
	asPodium := c.runsAsPodium(ctx, login, c.routineRefOf(g.turnID))
	persona, err := c.githubPersona(ctx, login, playbook, asPodium)
	if err != nil {
		return nil, Byline{}, err
	}
	if err := c.personalSecretsOK(ctx, login, playbook, persona, asPodium); err != nil {
		return nil, Byline{}, err
	}
	choice.CredentialOwner = c.turnCredentialOwner(ctx, sess, login, choice.Agent, false)
	if text, refused := c.keyRefused(ctx, choice, false); refused {
		return nil, Byline{}, errors.New(text)
	}
	// A delegated task is a container, never Claude Code on the chat host.
	c.recordDelegationCredential(ctx, dlg.ID,
		c.credentialFor(c.providerFor(choice.Agent, choice.CredentialOwner).ID, choice.CredentialOwner, false))
	mcpOwner := login
	if mcpOwner == "" {
		mcpOwner = g.login
	}
	// A playbook is strict: a server it names that this person cannot have fails here.
	// A task a run as Podium delegates acts as Podium too: its Linear is the Linear app's. One
	// delegated from Linear has Linear as its turn did: the person's own, else the app's.
	linear := c.linearAccessOf(ctx, login, c.routineRefOf(g.turnID), sourceKindOf(g.src, sess), playbook)
	servers, unavailable, err := c.mcpServers(ctx, j, mcpOwner, linear)
	if err != nil {
		if pfe := (*PersonFacingError)(nil); errors.As(err, &pfe) {
			// Kept as it is: the person reads these words, so nothing is put in front of them.
			return nil, Byline{}, pfe
		}
		return nil, Byline{}, fmt.Errorf("conductor: the delegated task's mcp servers: %w", err)
	}
	brief := c.brief(ctx, sess, j, dlg.ID, ev, entries, bundles, servers, choice)
	brief.Playbook.UnavailableMCPServers = unavailable
	if persona != nil {
		brief.Git = persona
	}
	who := g.requester
	if who.Name == "" && login != "" {
		// A grant from before requesters were carried, or a web chat's asker.
		who = c.requesterOf(ctx, login, g.src, InboundEvent{})
	}
	c.withRequestedBy(ctx, brief, login, who, persona)
	c.withOnBehalfOf(ctx, brief, who, login, sess.ID, dlg.ID, servers, persona)
	encoded, err := brief.Encode()
	if err != nil {
		return nil, Byline{}, fmt.Errorf("conductor: the delegated task's brief does not fit: %w", err)
	}
	// Keyed by the delegation id, which is what this task's brief carries as its turn id
	// and therefore what Mint checks the status of.
	capabilitySecret, err := c.provisionGitCapability(ctx, dlg.ID, playbook, login, persona != nil)
	if err != nil {
		return nil, Byline{}, err
	}
	taskSpec := c.taskSpec(g.src, c.placed(ctx, playbook), encoded, ev, bundles, servers, choice, capabilitySecret, login)
	applyWorkspace(taskSpec, sess, playbook)
	if opts.ReadOnly {
		taskSpec.WorkspaceReadOnly = true
		taskSpec.WorkspacePublishBase = false
		taskSpec.WorkspaceSession = c.readWorkspace(ctx, sess, playbook.Name)
	}
	task, err := c.podium.CreateTask(ctx, taskSpec, int32(playbook.Priority), playbook.Name)
	if err != nil {
		if capabilitySecret != "" {
			c.dropGitCapability(ctx, dlg.ID, playbook)
		}
		return nil, Byline{}, fmt.Errorf("conductor: creating the delegated task failed: %w", err)
	}
	// What answered, said under the task's answer. A task never spends a Claude plan: that
	// is the chat host's alone (credentialOwner).
	return task, c.bylineFor(ctx, brief.Provider.ID, choice.Model, choice.CredentialOwner, false), nil
}

// followDelegation starts the goroutine that relays a delegated task and records how it
// ended. It is used both by Delegate and by the recovery pass on start.
func (c *Conductor) followDelegation(
	_ context.Context, src Source, dlg store.Delegation, playbook profiles.Playbook, lastSeq uint64,
	byline Byline,
) {
	run := &delegationRun{
		sink: &sink{
			c:   c,
			src: src,
			ref: dlg.TriggerRef,
			// No placeholder: the conversation has nothing of this task's on screen to
			// replace, so its progress arrives as its own messages.
			taskID:  dlg.TaskID,
			speaker: Speaker{Playbook: dlg.Playbook},
			byline:  byline,
		},
		dlg:      dlg,
		playbook: playbook,
		lastSeq:  lastSeq,
	}
	// A task resumed after its answer was relayed will not say it again, so the row is how
	// this conductor knows it is only waiting for a follow-up.
	run.answered.Store(dlg.AnsweredAt != nil)
	c.mu.Lock()
	if c.liveDelegations == nil {
		c.liveDelegations = map[string]*delegationRun{}
	}
	c.liveDelegations[dlg.ID] = run
	c.mu.Unlock()

	// The conductor's own context, not the caller's: Delegate is an RPC and its context is
	// cancelled as soon as the response is written, whereas the task being followed here
	// runs for as long as it runs. See Conductor.background.
	runCtx := c.background()
	// Followed here, and nowhere else while this conductor lives: a second conductor adopts it
	// only once this one stops renewing.
	c.acquire(runCtx, store.DelegationLease(dlg.ID))
	c.wg.Add(1)
	go func() {
		defer c.wg.Done()
		defer func() {
			c.mu.Lock()
			delete(c.liveDelegations, dlg.ID)
			c.mu.Unlock()
			if runCtx.Err() == nil {
				c.release(runCtx, store.DelegationLease(dlg.ID))
			}
		}()
		run.run(runCtx)
	}()
}

// GetDelegation is where a delegated task has got to, and the last thing it said on the way.
// A turn may ask about work of this conversation, including a task an earlier turn started
// that is still running — that is how a follow-up injects into it.
func (c *Conductor) GetDelegation(ctx context.Context, token, id string) (store.Delegation, string, error) {
	g, ok := c.grantFor(ctx, token)
	if !ok {
		return store.Delegation{}, "", ErrNoTurn
	}
	dlg, err := c.store.GetDelegation(ctx, id)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return store.Delegation{}, "", ErrDelegationNotFound
	case err != nil:
		return store.Delegation{}, "", err
	case dlg.SessionID != g.sessionID:
		// Deliberately the same answer as "no such delegation": one conversation does not
		// get to discover another's work by probing ids. The session is the conversation;
		// a Slack thread's ref is one message of it.
		return store.Delegation{}, "", ErrDelegationNotFound
	}
	return dlg, c.delegationProgress(id), nil
}

// Delegations is this conversation's delegated tasks: everything this turn has started,
// plus any still running from an earlier turn of the same conversation, oldest first.
func (c *Conductor) Delegations(ctx context.Context, token string) ([]store.Delegation, error) {
	g, ok := c.grantFor(ctx, token)
	if !ok {
		return nil, ErrNoTurn
	}
	mine, err := c.store.DelegationsForTurn(ctx, g.turnID)
	if err != nil {
		return nil, err
	}
	running, err := c.store.RunningDelegationsForSession(ctx, g.sessionID)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(mine))
	out := make([]store.Delegation, 0, len(mine)+len(running))
	for _, dlg := range mine {
		seen[dlg.ID] = struct{}{}
		out = append(out, dlg)
	}
	for _, dlg := range running {
		if _, ok := seen[dlg.ID]; ok {
			continue
		}
		out = append(out, dlg)
	}
	return out, nil
}

// InjectDelegation delivers one human message into a running delegated task of this
// conversation. The container stays up.
func (c *Conductor) InjectDelegation(ctx context.Context, token, id, text string) (store.Delegation, error) {
	dlg, _, err := c.GetDelegation(ctx, token, id)
	if err != nil {
		return store.Delegation{}, err
	}
	if dlg.Status != store.TurnRunning || dlg.TaskID == "" {
		return store.Delegation{}, ErrDelegationOver
	}
	if err := c.podium.InjectTask(ctx, dlg.TaskID, text); err != nil {
		return store.Delegation{}, fmt.Errorf("conductor: injecting into the delegated task failed: %w", err)
	}
	c.mu.Lock()
	run := c.liveDelegations[dlg.ID]
	c.mu.Unlock()
	if run != nil {
		// Working again: a new instruction is not a follow-up it may be stopped for.
		run.answered.Store(false)
	}
	if err := c.store.SetDelegationAnswered(ctx, dlg.ID, false); err != nil {
		c.logger.WarnContext(ctx, "recording that a delegated task is working again failed",
			"delegation_id", dlg.ID, "error", err)
	}
	if g, ok := c.grantFor(ctx, token); ok {
		dlg = c.moveDelegation(ctx, dlg, run, g)
	}
	c.delegationChanged(ctx, dlg.SessionID)
	return dlg, nil
}

// moveDelegation makes the message the injecting turn answers the one a running delegation
// answers under from now on. A follow-up is its own message, with its own trigger: the task's
// steps, its answer and the reactions that say how the work went belong under it, and the
// message the task was first started for keeps what it already shows.
//
// Only within one source. A follow-up typed into the web copy of a Slack thread leaves the
// task answering in the thread, where the person who asked first is reading.
//
// Recorded, so a conductor that resumes the delegation after a restart relays to the same
// place. A delegation another conductor is following moves there only when that one resumes
// it: until then its relay goes on under the old message.
func (c *Conductor) moveDelegation(ctx context.Context, dlg store.Delegation, run *delegationRun, g turnGrant) store.Delegation {
	if g.ref == "" || g.ref == dlg.TriggerRef || g.src == nil {
		return dlg
	}
	if run != nil {
		if src, _ := run.place(); src == nil || src.Kind() != g.src.Kind() {
			return dlg
		}
	}
	if err := c.store.SetDelegationTriggerRef(ctx, dlg.ID, g.ref); err != nil {
		// Not moved, here or in the row: the follow-up's answer goes under the first
		// message, which is where it went before delegations moved at all.
		c.logger.WarnContext(ctx, "moving a delegated task to the follow-up it was given failed",
			"delegation_id", dlg.ID, "error", err)
		return dlg
	}
	from := dlg.TriggerRef
	dlg.TriggerRef = g.ref
	if run == nil {
		return dlg
	}
	oldSrc, _ := run.place()
	run.moveTo(g.src, g.ref)
	c.handoverEnded(ctx, oldSrc, from, dlg.ID, false)
	c.handedOver(ctx, g.src, g.ref, dlg.ID, false)
	c.logger.InfoContext(ctx, "a delegated task now answers the follow-up injected into it",
		"delegation_id", dlg.ID, "task_id", dlg.TaskID)
	return dlg
}

// handedOver tells a source that shows a turn and its delegated task as one piece of work
// (Handover) that the work under ref is now delegation id's. turnEnded is for a delegation
// resumed after a restart, whose turn is long over.
func (c *Conductor) handedOver(ctx context.Context, src Source, ref, id string, turnEnded bool) {
	if h, ok := src.(Handover); ok && ref != "" {
		h.HandedOver(ctx, ref, id, turnEnded)
	}
}

// handoverEnded tells it that delegation id no longer answers under ref. Saying it twice is
// nothing.
func (c *Conductor) handoverEnded(ctx context.Context, src Source, ref, id string, failed bool) {
	if h, ok := src.(Handover); ok && ref != "" {
		h.HandoverEnded(ctx, ref, id, failed)
	}
}

// CancelDelegation stops a delegated task. It is the same cancel `podium task cancel`
// performs, so the node sends the same SIGTERM and honours the same grace, and the run
// following it records the outcome as it would for any other ending.
//
// A task that has already answered and is only waiting for a follow-up is not cancelled:
// its work is done and was said, and a cancel would record it as cancelled and tell the
// conversation so, under the answer it just gave. It is released instead, as it is when
// another task needs its workspace: told to stop waiting, it exits 0 and ends succeeded.
func (c *Conductor) CancelDelegation(ctx context.Context, token, id, reason string) (store.Delegation, error) {
	dlg, _, err := c.GetDelegation(ctx, token, id)
	if err != nil {
		return store.Delegation{}, err
	}
	if dlg.Status != store.TurnRunning {
		return store.Delegation{}, ErrDelegationOver
	}
	if dlg.TaskID == "" {
		return store.Delegation{}, ErrDelegationOver
	}
	if reason == "" {
		reason = "the turn that delegated this cancelled it"
	}
	c.mu.Lock()
	run := c.liveDelegations[dlg.ID]
	c.mu.Unlock()
	switch {
	case run != nil && run.answered.Load():
		c.logger.InfoContext(ctx, "a delegated task asked to stop had already answered; releasing it",
			"delegation_id", dlg.ID, "task_id", dlg.TaskID, "reason", reason)
		c.endAnswered(run, reason)
		return dlg, nil
	case run == nil && dlg.AnsweredAt != nil:
		// Followed by another conductor, or not resumed here yet: the row is what says it
		// is waiting. Told to stop, it exits 0 and whoever follows it records it succeeded.
		err := c.podium.EndTaskWait(ctx, dlg.TaskID)
		if err == nil {
			c.logger.InfoContext(ctx, "a delegated task asked to stop had already answered; told it to stop waiting",
				"delegation_id", dlg.ID, "task_id", dlg.TaskID, "reason", reason)
			return dlg, nil
		}
		c.logger.WarnContext(ctx, "telling an answered task to stop waiting failed; cancelling it",
			"delegation_id", dlg.ID, "task_id", dlg.TaskID, "error", err)
	}
	if err := c.podium.CancelTask(ctx, dlg.TaskID, reason); err != nil {
		return store.Delegation{}, fmt.Errorf("conductor: cancelling the delegated task failed: %w", err)
	}
	return dlg, nil
}

// endAnswered releases a task that has answered and, if it is still running endWaitGrace
// later — a runtime too old to know end_wait keeps waiting — cancels it. Either way it ends
// succeeded: a released task's cancel is not a failure (delegationRun.run).
func (c *Conductor) endAnswered(run *delegationRun, reason string) {
	ctx := c.background()
	run.release(ctx, reason)
	time.AfterFunc(endWaitGrace, func() {
		c.mu.Lock()
		live := c.liveDelegations[run.dlg.ID] == run
		c.mu.Unlock()
		if live && ctx.Err() == nil {
			run.cancelRelease(ctx, reason)
		}
	})
}

// delegationProgress is the last thing a live delegated task said on its way to an answer,
// or "" for one that is not running in this process.
func (c *Conductor) delegationProgress(id string) string {
	c.mu.Lock()
	run := c.liveDelegations[id]
	c.mu.Unlock()
	if run == nil {
		return ""
	}
	return run.progressText()
}

// delegationRun is one delegated task being followed. It is the turnRun of a thing that is
// not a turn: the same relay, the same artifact resolution and the same classification, with
// the delegations table where the turns table would be and no reactions, no accounting and
// no memory retain — none of which belong to a task somebody's turn asked for.
type delegationRun struct {
	*sink
	dlg      store.Delegation
	playbook profiles.Playbook
	lastSeq  uint64
	// answered is set when the task's answer arrives and cleared when something is injected
	// into it: an answered task is only waiting for a follow-up. released is set when the
	// conductor told it to stop waiting to free its workspace for another task, which is not
	// a failure, and releasedAt is when. cancelled is set once that release fell back to a
	// cancel.
	answered   atomic.Bool
	released   atomic.Bool
	releasedAt atomic.Int64
	cancelled  atomic.Bool

	// watch is this task as the watchdog sees it (watchdog.go).
	watch *watch

	mu       sync.Mutex
	progress string
	// acct is what the task said it cost, nil until it says so. Unlike a turn's there is no
	// turn.json fallback: settle has no artifact to read it from, so the message is the only
	// route and a task that never sends one is recorded as unpriced.
	acct *accounting
}

// readAccounting records what a delegated task said it cost. A document that does not parse
// is a bug in the runtime, not a failed task, so it is logged and dropped.
func (r *delegationRun) readAccounting(ctx context.Context, raw []byte) {
	var a accounting
	if err := json.Unmarshal(raw, &a); err != nil {
		r.c.logger.WarnContext(ctx, "a delegated task's accounting does not parse",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "error", err)
		return
	}
	r.acct = &a
}

func (r *delegationRun) run(ctx context.Context) {
	c := r.c
	dlg := r.dlg
	r.watch = &watch{
		taskID: dlg.TaskID, sessionID: dlg.SessionID, playbook: dlg.Playbook, sink: r.sink,
		// A wedged task cannot be interrupted, only replaced: the same playbook and
		// instruction, in the same conversation, once the old one has let the workspace go.
		restart: func(ctx context.Context) error {
			src, ref := r.place()
			g := turnGrant{turnID: dlg.TurnID, sessionID: dlg.SessionID, ref: ref, src: src}
			_, err := c.delegate(ctx, g, dlg.Playbook, restartedInstruction(dlg.Instruction),
				DelegateOptions{ReadOnly: dlg.ReadOnly, Wait: true})
			return err
		},
	}
	defer c.startWatch(r.watch)()
	if err := r.recall(ctx, c.podium.Tasks, r.lastSeq); err != nil {
		c.logger.WarnContext(ctx, "reading back what a resumed delegated task already said failed",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "error", err)
	}
	f := &follower{
		tasks:       c.podium.Tasks,
		taskID:      r.dlg.TaskID,
		lastSeq:     r.lastSeq,
		onEvent:     r.onEvent,
		onReconnect: c.metrics.FollowReconnects.Inc,
	}
	followErr := f.follow(ctx)
	r.flushProgress(ctx)
	if ctx.Err() != nil {
		// A shutdown mid-task. The row stays running and the recovery pass picks it up on
		// the next start — which is the whole reason the row exists.
		c.logger.InfoContext(ctx, "stopping while a delegated task is in flight; it will be resumed",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID)
		return
	}
	if followErr != nil {
		c.logger.WarnContext(ctx, "following a delegated task ended early",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "error", followErr)
		// Same rule as a turn's task: one that keeps running with nobody listening holds a
		// node slot, spends money, and can finish by opening a pull request that was never
		// announced to the person who asked for it.
		if err := c.podium.CancelTask(ctx, r.dlg.TaskID, fmt.Sprintf(
			"the conductor stopped following this delegated task: %v", followErr)); err != nil {
			c.logger.ErrorContext(ctx, "cancelling an abandoned delegated task failed",
				"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "error", err)
		}
	}

	task, err := getTaskWithRetry(ctx, c.podium.Tasks, r.dlg.TaskID, terminalStatusBudget)
	if err != nil {
		c.logger.ErrorContext(ctx, "reading a delegated task back failed",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "error", err)
		src, ref := r.place()
		c.post(ctx, src, ref, Outbound{Type: OutFailure, TaskID: r.dlg.TaskID, Speaker: r.speaker, Text: fmt.Sprintf(
			"I lost track of the `%s` task I started for this. Task `%s`.", r.dlg.Playbook, r.dlg.TaskID)})
		r.finish(ctx, store.TurnFailed)
		return
	}

	r.settle(ctx, task)
	src, ref := r.place()
	result := classify(task, r.playbook.Timeout.Std())
	c.noteRefusal(ctx, r.dlg.Backend.Provider, r.answer(), result.Status == store.TurnFailed)
	if r.released.Load() && task.GetStatus() == podiumv1.TaskStatus_TASK_STATUS_CANCELLED {
		// It had answered and was waiting for a follow-up when another task needed its
		// workspace, and did not stop waiting when told. Its work is done and was said;
		// cancelling it is not a failure.
		result = outcome{Status: store.TurnSucceeded}
	}
	if result.Post != "" {
		c.dropAnnouncement(r.dlg.ID)
		c.logger.WarnContext(ctx, "a delegated task did not succeed", "delegation_id", r.dlg.ID,
			"task_id", task.GetId(), "status", task.GetStatus().String(),
			"exit_code", task.GetExitCode(), "failure_reason", task.GetFailureReason())
		c.post(ctx, src, ref, Outbound{
			Type: OutFailure, TaskID: r.dlg.TaskID, Speaker: r.speaker, Text: result.Post,
			CancelReason: result.CancelReason,
		})
	}
	if note := previewNote(task, true); note != "" {
		c.post(ctx, src, ref, Outbound{Type: OutFinal, TaskID: r.dlg.TaskID, Speaker: r.speaker, Text: note})
	}
	r.finish(ctx, result.Status)
}

// onEvent is the relay, and it reads the accounting rather than dropping it.
//
// It used to drop it, on the grounds that a delegated task's cost belonged to no turn row.
// That was true and it was the wrong conclusion: a conversation is answered by the assistant
// and the container does the work, so a delegation IS the unit of spend for everything a
// chat asks for. The cost went to a Debug log line — which is off — and from there nowhere.
// The row carries it now, and the usage screen reads it beside a turn's.
func (r *delegationRun) onEvent(ctx context.Context, e *podiumv1.TaskEvent) {
	r.c.observeWatch(ctx, r.watch, e)
	if e.GetKind() == podiumv1.TaskEventKind_TASK_EVENT_KIND_ARTIFACT {
		r.onArtifact(ctx, e)
		return
	}
	if e.GetKind() != podiumv1.TaskEventKind_TASK_EVENT_KIND_MESSAGE {
		return
	}
	msg := e.GetMessage()
	if msg == nil || msg.GetType() == MsgHeartbeat {
		return
	}
	if msg.GetType() == MsgAccounting {
		r.readAccounting(ctx, []byte(msg.GetText()))
		return
	}
	// Before the task's first word, so "Working on this in a `podium` task" cannot arrive
	// after the task has already started talking about it.
	r.c.sayAnnouncement(ctx, r.dlg.ID)

	// The same rule the sink applies: anything that is not a final is progress. It is
	// recorded here as well as relayed, because a turn polling GetDelegation wants to see
	// movement rather than only "running".
	if msg.GetType() != OutFinal && msg.GetType() != OutQuestion && msg.GetType() != MsgQuestion &&
		msg.GetType() != MsgActivity {
		r.setProgress(msg.GetText())
	}
	r.relay(ctx, e)
	if msg.GetType() == OutFinal && !r.answered.Swap(true) {
		// The work handed over under this ref has its answer.
		src, ref := r.place()
		r.c.handoverEnded(ctx, src, ref, r.dlg.ID, false)
		if err := r.c.store.SetDelegationAnswered(ctx, r.dlg.ID, true); err != nil {
			r.c.logger.WarnContext(ctx, "recording that a delegated task has answered failed",
				"delegation_id", r.dlg.ID, "error", err)
		}
		// An answered task is not the chat's work any more (Chat.TaskRunning), though it
		// stays up for a follow-up: open screens stop saying "working" now, not when it exits.
		r.c.delegationChanged(ctx, r.dlg.SessionID)
	}
	src, ref := r.place()
	if msg.GetType() == MsgQuestion || msg.GetType() == OutQuestion {
		r.c.setAwaiting(r.dlg.SessionID, r.dlg.TaskID)
		if err := src.React(ctx, ref, ReactionAwaiting); err != nil {
			r.c.logger.WarnContext(ctx, "marking a delegated task as awaiting a reply failed",
				"delegation_id", r.dlg.ID, "error", err)
		}
		return
	}
	if r.c.clearAwaiting(r.dlg.SessionID, r.dlg.TaskID) {
		if err := src.React(ctx, ref, ReactionWorking); err != nil {
			r.c.logger.WarnContext(ctx, "marking a delegated task as working again failed",
				"delegation_id", r.dlg.ID, "error", err)
		}
	}
}

// settle resolves the files the task's answer asked for. Unlike a turn's settle there is no
// turn.json to fall back on and no chat title to apply: neither is a delegated task's job.
func (r *delegationRun) settle(ctx context.Context, task *podiumv1.Task) {
	if len(r.attachments) == 0 {
		return
	}
	list, err := r.c.podium.ListArtifacts(ctx, task.GetId())
	if err != nil {
		r.c.logger.WarnContext(ctx, "listing a delegated task's artifacts failed",
			"delegation_id", r.dlg.ID, "task_id", task.GetId(), "error", err)
		return
	}
	byName := make(map[string]*podiumv1.Artifact, len(list))
	for _, a := range list {
		byName[a.GetName()] = a
	}
	r.attachAll(ctx, byName)
}

func (r *delegationRun) finish(ctx context.Context, status string) {
	r.c.clearAwaiting(r.dlg.SessionID, r.dlg.TaskID)
	r.c.dropQuestion(ctx, r.dlg.SessionID, "", r.dlg.TaskID)
	answer := r.answer()
	var numTurns *int
	var cost *float64
	if r.acct != nil {
		numTurns, cost = r.acct.NumTurns, r.acct.TotalCostUSD
	} else if status == store.TurnSucceeded {
		// The same hole a turn reports, for the same reason: a task that ran and spent money
		// and recorded neither is money the usage screen cannot show.
		r.c.logger.WarnContext(ctx, "a delegated task succeeded but reported no accounting, "+
			"so its num_turns and cost_usd are unrecorded",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "playbook", r.dlg.Playbook)
		r.c.metrics.TurnsWithoutAccounting.Inc()
	}
	// As turnRun.finish does, and for the same reason.
	r.c.dropGitCapability(ctx, r.dlg.ID, r.playbook)
	if err := r.c.finishDelegation(ctx, r.dlg, status, answer, numTurns, cost); err != nil {
		r.c.logger.ErrorContext(ctx, "recording how a delegated task ended failed",
			"delegation_id", r.dlg.ID, "status", status, "error", err)
	}
	if t, ok := r.acct.tokens(); ok {
		if err := r.c.store.SetDelegationTokens(ctx, r.dlg.ID, t); err != nil {
			r.c.logger.WarnContext(ctx, "recording a delegated task's tokens failed",
				"delegation_id", r.dlg.ID, "error", err)
		}
	}
	// The pull requests THIS answer named. A delegated task is where a pull request now
	// comes from — the assistant has no repository to open one from — so a conversation
	// whose only link was read off the turn's own final never carried one at all.
	src, ref := r.place()
	r.c.linkPullRequests(ctx, src, ref, answer,
		"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID)
	r.c.metrics.Delegations.WithLabelValues(r.dlg.Playbook, status).Inc()
	r.c.notifyAway(ctx, src, ref, r.dlg, status, answer)
	// After whatever the task's end said, so that is what the work under ref ended on.
	r.c.handoverEnded(ctx, src, ref, r.dlg.ID, status != store.TurnSucceeded)
	r.c.logger.InfoContext(ctx, "a delegated task finished", "delegation_id", r.dlg.ID,
		"task_id", r.dlg.TaskID, "playbook", r.dlg.Playbook, "status", status)
}

// release tells a task that has answered and is waiting for a follow-up to stop waiting: so
// another task can have its workspace, or because the turn asked for it to stop. It exits as
// it does when the wait runs out: the node stores the snapshot and the task finishes
// succeeded. Only when the task cannot be told is it cancelled, with reason.
func (r *delegationRun) release(ctx context.Context, reason string) {
	r.releasedAt.Store(time.Now().UnixNano())
	r.released.Store(true)
	if err := r.c.podium.EndTaskWait(ctx, r.dlg.TaskID); err != nil {
		r.c.logger.WarnContext(ctx, "telling a waiting task to stop waiting failed; cancelling it",
			"delegation_id", r.dlg.ID, "task_id", r.dlg.TaskID, "error", err)
		r.cancelRelease(ctx, reason)
	}
}

// releasedFor is how long ago the task was released.
func (r *delegationRun) releasedFor() time.Duration {
	return time.Since(time.Unix(0, r.releasedAt.Load()))
}

// cancelRelease cancels a released task that did not stop waiting. The node stores the
// snapshot on the way out, as it does for any cancel.
func (r *delegationRun) cancelRelease(ctx context.Context, reason string) {
	if r.cancelled.Swap(true) {
		return
	}
	if err := r.c.podium.CancelTask(ctx, r.dlg.TaskID, reason); err != nil {
		r.c.logger.WarnContext(ctx, "cancelling a released task failed", "delegation_id", r.dlg.ID,
			"task_id", r.dlg.TaskID, "error", err)
	}
}

func (r *delegationRun) setProgress(text string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.progress = text
}

func (r *delegationRun) progressText() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.progress
}

// recoverDelegations resumes following every delegated task that was in flight when this
// process stopped. A delegation's task runs on a NODE and does not care that the conductor
// died, so the alternative to this is a container finishing work nobody is listening for.
func (c *Conductor) recoverDelegations(ctx context.Context, startup bool) {
	running, err := c.store.RunningDelegations(ctx)
	if err != nil {
		c.logger.ErrorContext(ctx, "reading the delegations that were in flight failed", "error", err)
		return
	}
	profile := c.profiles.Current()
	c.mu.Lock()
	runStarted := c.runStarted
	c.mu.Unlock()
	for _, dlg := range running {
		if startup && !runStarted.IsZero() && !dlg.CreatedAt.Before(runStarted) {
			// Recorded by this process while the pass ran: the turn surface serves before
			// Run's recovery finishes, and a delegation's row comes before its task. It is
			// in flight here, not left behind — failing it as "its task never was" would
			// fail a task that is about to start.
			continue
		}
		sess, err := c.store.GetSession(ctx, dlg.SessionID)
		if err != nil {
			c.logger.ErrorContext(ctx, "a running delegation has no session",
				"delegation_id", dlg.ID, "error", err)
			continue
		}
		src := c.sourceForRef(ctx, sess.SourceKind, dlg.TriggerRef)
		c.mu.Lock()
		_, following := c.liveDelegations[dlg.ID]
		c.mu.Unlock()
		if following || (dlg.TaskID == "" && !startup) {
			// Followed here already; or not started yet, which only the conductor that
			// recorded it can tell apart from one that never will be.
			continue
		}
		if !c.acquire(ctx, store.DelegationLease(dlg.ID)) {
			// Another conductor is following it.
			continue
		}
		if dlg.TaskID == "" {
			// Recorded, and its task never was. Nothing is running.
			c.logger.WarnContext(ctx, "a delegation was recorded but its task never was; failing it",
				"delegation_id", dlg.ID)
			if err := c.finishDelegation(ctx, dlg, store.TurnFailed, "", nil, nil); err != nil {
				c.logger.ErrorContext(ctx, "failing an orphaned delegation failed",
					"delegation_id", dlg.ID, "error", err)
			}
			c.release(ctx, store.DelegationLease(dlg.ID))
			continue
		}
		if src == nil {
			c.logger.WarnContext(ctx, "a running delegation's source is not configured; leaving it alone",
				"delegation_id", dlg.ID, "source_kind", sess.SourceKind)
			continue
		}
		lastSeq, err := c.store.MaxRelayedSeq(ctx, dlg.TaskID)
		if err != nil {
			c.logger.ErrorContext(ctx, "reading the relay high-water mark of a delegated task failed",
				"delegation_id", dlg.ID, "task_id", dlg.TaskID, "error", err)
			continue
		}
		c.logger.InfoContext(ctx, "resuming a delegated task that was in flight",
			"delegation_id", dlg.ID, "task_id", dlg.TaskID, "from_seq", lastSeq)
		if dlg.AnsweredAt == nil {
			// Still working on what it was handed. The turn that handed it over ended with
			// the process that ran it, so the work's outcome is the task's to show.
			c.handedOver(ctx, src, dlg.TriggerRef, dlg.ID, true)
		}
		// The row records the model and not whose credential the task was started on.
		c.followDelegation(ctx, src, dlg, profile.Playbooks[dlg.Playbook], lastSeq, bylineOfBackend(dlg.Backend))
	}
}

// CancelDelegationsForRef stops every delegated task of one conversation and reports how
// many it asked to stop. It is what deleting a chat has to do: the chat is the owner, so
// deleting it ends the work it owns.
func (c *Conductor) CancelDelegationsForRef(ctx context.Context, ref, reason string) (int, error) {
	running, err := c.store.RunningDelegationsForRef(ctx, ref)
	if err != nil {
		return 0, err
	}
	stopped := 0
	for _, dlg := range running {
		if dlg.TaskID == "" {
			continue
		}
		if err := c.podium.CancelTask(ctx, dlg.TaskID, reason); err != nil {
			c.logger.WarnContext(ctx, "cancelling a delegated task of a deleted conversation failed",
				"delegation_id", dlg.ID, "task_id", dlg.TaskID, "error", err)
			continue
		}
		stopped++
	}
	return stopped, nil
}

func containsString(all []string, want string) bool {
	for _, s := range all {
		if s == want {
			return true
		}
	}
	return false
}

// ChatWatcher is told that a chat's row changed, so every screen watching it re-reads it. The
// chat broadcaster implements it; it is how an open chat learns a delegated task started or
// finished (Chat.TaskRunning), which nothing else it is sent says.
type ChatWatcher interface {
	ChatChanged(ctx context.Context, chatID string)
}

// finishDelegation records how a delegation ended and tells the conversation's open screens,
// so a task block stops saying "working" the moment its task does.
func (c *Conductor) finishDelegation(
	ctx context.Context, dlg store.Delegation, status, answer string, numTurns *int, cost *float64,
) error {
	err := c.store.FinishDelegation(ctx, dlg.ID, status, answer, numTurns, cost)
	c.delegationChanged(ctx, dlg.SessionID)
	return err
}

// delegationChanged re-announces the chat a delegation belongs to. Best effort: a chat that
// cannot be found (a conversation with no record) has no screen to tell.
func (c *Conductor) delegationChanged(ctx context.Context, sessionID string) {
	w, ok := c.mirror.(ChatWatcher)
	if !ok || c.store == nil || sessionID == "" {
		return
	}
	sess, err := c.store.GetSession(ctx, sessionID)
	if err != nil {
		return
	}
	chat, err := c.store.ChatBySourceKey(ctx, sess.SourceKey)
	if err != nil {
		return
	}
	w.ChatChanged(ctx, chat.ID)
}
