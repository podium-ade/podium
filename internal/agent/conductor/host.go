package conductor

// A host turn is the same runtime, running the same brief, as a child of this process
// instead of inside a task container.
//
// Why it exists: a chat message is one exchange in a conversation, and a container per
// message pays an image pull, a clone and a cold start before the first word. A host turn
// answers in seconds and hands the work that actually needs a container — a repository, a
// Docker daemon, a browser — to a task, through the delegation tools.
//
// What it gives up is the fence, and that decides everything else in this file. There is no
// container: the runtime is a child of the conductor, on the machine that holds the master
// key, the provider credential and the operator's own files. So a host turn gets hostTools
// and nothing else — no filesystem tools, no repositories to read — a HOME of its own, and
// an environment built up from empty rather than inherited, so nothing this process was
// started with lands within a model's reach.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"connectrpc.com/connect"

	"github.com/podium-ade/podium/internal/agent/mcp"
	"github.com/podium-ade/podium/internal/agent/skills"
	"github.com/podium-ade/podium/internal/agent/store"
)

// TurnTokenEnv holds a host turn's delegation token in its runtime's environment, and its
// name is what the brief carries so the runtime can find it. Written by the conductor and
// read by agent/runtime/src/mcp.ts; an operator never sets it.
const TurnTokenEnv = "PODIUM_TURN_TOKEN"

// The environment a host turn's runtime is given to find its way back here. Both are
// literals rather than imports: the first is internal/runner.EnvEventsSock and the second is
// RunnerPathEnv in agent/runtime/src/emit.ts, and this package deliberately depends on
// neither the task-side CLI nor the runtime's source.
const (
	hostEventsSockEnv = "PODIUM_EVENTS_SOCK"
	hostRunnerPathEnv = "PODIUM_RUNNER_PATH"
)

// hostKindMessage is the one runner event kind a host turn reads. The others describe a
// container it does not have.
const hostKindMessage = "message"

// hostSockPathMax is the portable AF_UNIX sun_path budget, as internal/node/docker uses:
// 104 bytes on Darwin and 108 on Linux, less the NUL and some slack. A jail whose socket
// path would not fit is made in the OS temp directory instead.
const hostSockPathMax = 100

// hostGrace is how long a cancelled host turn has to report what it managed before it is
// killed. It matches the node's grace for a task, because it buys the same thing: the
// runtime forwards SIGTERM to the harness and still emits its final.
const hostGrace = 30 * time.Second

// hostSkillsDir is where a host turn's skills are written, relative to the turn's HOME,
// which is also how the brief says it: the jail is made after the brief is encoded.
const hostSkillsDir = ".podium/skills"

// hostMaxLine caps one line of the event protocol, as the node's reader does.
const hostMaxLine = 64 * 1024

// hostRecordGrace is how long a cancelled turn gets to record that it was cancelled, on a
// context of its own because the one it was cancelled with can no longer write anything.
const hostRecordGrace = 5 * time.Second

// hostDrainGrace is how long the event socket keeps accepting after the runtime has exited,
// so a message the runtime sent but this process had not accepted yet is still read. See
// hostLink.close, which is the whole explanation.
//
// It is short because it is not waiting for anything to be sent: the child is already gone,
// and this only drains a queue it finished filling. A var so the test that hammers this can
// shrink it; nothing else writes it.
var hostDrainGrace = 100 * time.Millisecond

// hostTools is every tool the assistant may use, and the only tool list in Podium that no
// document can change.
//
// It is SHORT ON PURPOSE. The assistant has no container around it, so `bash` here would be
// a shell on the conductor's own machine and `read` a window onto ~/.podium — the master
// key, the credential row, the operator's home. It also has no workspace: it clones nothing,
// so a filesystem tool has nothing legitimate to point at and every path it could reach
// belongs to somebody else.
//
// What is left is enough to hold a conversation — the transcript is in the brief, memory and
// the delegation tools arrive as MCP servers — and anything that needs to touch a disk
// becomes a delegated task, which is the whole design.
//
// The first turn of a chat still names the conversation. It does not get `write` to do that:
// the harness names the session beside the first step, and the runtime writes that name to
// chat-title.txt inside this turn's jail.
var hostTools = []string{"webfetch", "todowrite"}

// Everything a host turn ever says about its own failures. None of them names a path, a
// binary or a provider: that is what the log is for.
const (
	hostFailedToStart = "Something went wrong on my side and I could not run this. An operator should check the logs."
	hostNoCredential  = "I have no model credential to answer with. An operator needs to set one on the Settings tab."
	hostSaidNothing   = "I ran this and it ended without saying anything at all. An operator should check the logs."
	// hostTimedOut names the limit, because it is the one thing a reader can act on: ask
	// for less, or have an operator raise profile.yaml's timeout.
	hostTimedOut = "I ran for %s without finishing, so I stopped. Anything above this is " +
		"incomplete. A task I started keeps running and will answer on its own."
	// hostMCPTokenStale is an MCP server the assistant was granted whose token the secret
	// store no longer holds, which is what removing it with the CLI leaves behind.
	hostMCPTokenStale = "The token for the MCP server `%s` is no longer stored. " +
		"An operator needs to save it again, or sign in again, on the MCP screen."
)

// mcpTokenStaleError is a granted MCP server whose token the secret store no longer holds.
type mcpTokenStaleError struct{ server string }

func (e mcpTokenStaleError) Error() string {
	return "mcp server " + e.server + " has no token in the secret store"
}

// mcpToken reads a granted server's token from the secret store. A host turn runs in this
// process, with no node to resolve a secret for it. A person's token stored before it
// belonged on their own list is read from its old global name.
func (c *Conductor) mcpToken(ctx context.Context, srv mcp.Server) (string, error) {
	if srv.AuthKind == mcp.AuthLinearApp {
		// The Linear app's own token, for a run as Podium (linearapp.go): read from the app,
		// not the secret store, which holds a copy only for task containers.
		if c.linearAppToken == nil {
			return "", mcpTokenStaleError{server: srv.Name}
		}
		token, err := c.linearAppToken(ctx)
		if err != nil || token == "" {
			return "", mcpTokenStaleError{server: srv.Name}
		}
		return token, nil
	}
	value, err := c.podium.ReadSecret(ctx, srv.Owner, mcp.CredentialSecret(srv))
	if connect.CodeOf(err) == connect.CodeNotFound && srv.Owner != "" {
		value, err = c.podium.ReadSecret(ctx, "", mcp.LegacyPersonalTokenSecret(srv.Owner, srv.Name))
	}
	if connect.CodeOf(err) == connect.CodeNotFound {
		return "", mcpTokenStaleError{server: srv.Name}
	}
	if err != nil {
		return "", fmt.Errorf("reading mcp server %s's token: %w", srv.Name, err)
	}
	return string(value), nil
}

// HostRuntime is what the conductor needs to run a turn itself. Nil in Options means every
// turn is a task, which is the only thing a conductor whose host has no runtime can do.
type HostRuntime struct {
	// Node is the node binary that runs Entry, "node" if empty.
	Node string
	// Entry is the built runtime's entrypoint on this host (agent/runtime/dist/main.js).
	Entry string
	// Runner is podium-runner on this host. The runtime invokes it once per message, and on
	// a host there is no node to bind-mount one in.
	Runner string
	// StateDir is where a turn's jail is made. Empty means the OS temp directory.
	StateDir string
	// MemoryMCPURL is the memory server as THIS HOST reaches it, which is not the URL a task
	// is given: a task is told host.docker.internal, which resolves in a container and
	// nowhere else.
	MemoryMCPURL string
	// MemoryAPIKey is the bearer for it. A task gets this as a Podium secret; a host turn
	// has no node to resolve one, so the value is handed to the child directly.
	MemoryAPIKey string
	// Credential answers with the bearer for a provider — the same one the task's secret
	// holds. Without it a host turn cannot start, because the runtime refuses a turn whose
	// provider key is unset.
	Credential func(ctx context.Context, provider string) (string, error)
	// PersonalCredential is one person's own key for a provider, when they set one (a personal
	// secret, spec.PersonalModelKeySecretName); empty when they did not. The chat host's gateway
	// spends it on that person's turns before the company's, and so does a host turn the
	// conductor decided spends it (profiles.Choice.CredentialOwner). Nil is nobody's.
	PersonalCredential func(ctx context.Context, login, provider string) (string, error)
	// TurnURL is the conductor's own address as a host turn reaches it — loopback, the same
	// listener the operator API is on, with TurnService mounted beside it. Empty means this
	// conductor offers no delegation: a host turn then answers with what it has and cannot
	// start a task, which is a working configuration and a poor one.
	TurnURL string
	// PullRequestMCPURL is the conductor's read-only pull-request MCP server as a host turn
	// reaches it. A turn on a pull request gets it, authenticated with its own token. Empty
	// leaves it out.
	PullRequestMCPURL string
	// GitHubReadMCPURL is the conductor's read-only GitHub reader (githubread.go) as a host
	// turn reaches it. A routine's turn gets it. Empty leaves it out.
	GitHubReadMCPURL string
	// Isolation is how a host turn is fenced from this machine and from every other turn:
	// IsolationNone, the default, or IsolationBwrap. See isolation.go.
	Isolation string
	// Bwrap is the bubblewrap binary, "bwrap" if empty.
	Bwrap string
	// MemoryMax caps one turn's memory, in systemd's syntax ("1G", "768M"). Empty is no cap.
	// It runs the turn in a transient systemd scope of its own, so a turn that balloons is
	// killed alone rather than taking the conductor with it.
	MemoryMax string
	// SystemdRun is systemd-run, "systemd-run" if empty. Only read with MemoryMax set.
	SystemdRun string
	// Warm is how long a host turn stays up after it answers, for the next message of its
	// conversation. Zero leaves as soon as the turn ends. A warm turn holds its slot while it
	// waits, and gives it up to a turn that has work: see hostwarm.go.
	Warm time.Duration
}

// validate reports what is missing, naming the environment variable that supplies it.
func (h *HostRuntime) validate() error {
	switch {
	case h.Entry == "":
		return errors.New("conductor: a host runtime needs its entrypoint (PODIUM_AGENT_HOST_RUNTIME)")
	case h.Runner == "":
		return errors.New("conductor: a host runtime needs podium-runner (PODIUM_AGENT_RUNNER_BIN)")
	case h.Credential == nil:
		return errors.New("conductor: a host runtime needs a credential source")
	}
	return ValidateIsolation(h.Isolation, h.Bwrap)
}

// node is the binary that runs the runtime.
// hostPATH is PATH for a host turn. npm's global bin is prepended so `opencode` — installed
// the same way the runtime image installs it — is found even when podium-agent was started
// with a login-shell PATH that does not include it.
func hostPATH() string {
	path := os.Getenv("PATH")
	prefix, err := exec.Command("npm", "prefix", "-g").Output()
	if err != nil {
		return path
	}
	bin := filepath.Join(strings.TrimSpace(string(prefix)), "bin")
	if _, err := os.Stat(filepath.Join(bin, "opencode")); err != nil {
		return path
	}
	return bin + string(os.PathListSeparator) + path
}

func (h *HostRuntime) node() string {
	if h.Node == "" {
		return "node"
	}
	return h.Node
}

// hostBrief is what makes a brief a HOST brief: it says where the turn runs, hands it the
// playbooks it may delegate to, and points memory at the address THIS process reaches it on.
// It is applied after Conductor.brief, so one function still builds every brief there is.
//
// It takes nothing away, and it used to. A conversation once borrowed a playbook, so this
// function had to undo the borrowing — empty the repository list, drop the browser, replace
// the tools — and a reader had to hold two documents in their head to know what a turn
// actually got. The assistant has none of those things to begin with (see job.go), so there
// is nothing here to strip: what the brief says is what the turn was built with.
func (c *Conductor) hostBrief(b *Brief, menu []DelegablePlaybook, running []BriefRunningDelegation, previews []BriefPreview) {
	b.RunsOn = RunsOnHost
	// No node mounts the skills here: hostRun writes them into the turn's own HOME.
	if len(b.Playbook.Skills) > 0 {
		b.Playbook.SkillsDir = hostSkillsDir
	}
	// What it may delegate to. The short tool list the assistant runs with is only
	// defensible because this is here: the work it cannot do itself is work it hands to a
	// container.
	// A routine's turn has a token even with nothing to delegate to: routine_finish rides on
	// it. So does a web chat's, where the person may ask for a routine (create_routine).
	routines := b.Routine == nil && b.Source.Kind == SourceChat && c.creator() != nil
	// So does any person's conversation, where they may ask to be reminded of something.
	reminders := b.Routine == nil && reminderSources[b.Source.Kind] && c.store != nil
	if c.host.TurnURL != "" && (len(menu) > 0 || b.Routine != nil || routines || reminders) {
		b.Delegation = &BriefDelegation{
			URL:       c.host.TurnURL,
			TokenEnv:  TurnTokenEnv,
			Playbooks: menu,
			Running:   running,
			Previews:  previews,
			Routines:  routines,
			Reminders: reminders,
		}
	}
	// A pull request's own diff and files, read here rather than in a container. The turn's
	// token is its credential, so it rides only with a delegation block, which is what gets
	// a token minted.
	if b.Delegation != nil && b.Source.Kind == SourceGitHub && c.host.PullRequestMCPURL != "" {
		b.Playbook.MCPServers = append(b.Playbook.MCPServers, BriefMCPServer{
			Name: PullRequestMCPName, URL: c.host.PullRequestMCPURL, TokenEnv: TurnTokenEnv,
		})
	}
	// A routine's turn reads GitHub as its owner, here rather than in a container.
	if b.Delegation != nil && b.Routine != nil && c.host.GitHubReadMCPURL != "" {
		b.Playbook.MCPServers = append(b.Playbook.MCPServers, BriefMCPServer{
			Name: GitHubReadMCPName, URL: c.host.GitHubReadMCPURL, TokenEnv: TurnTokenEnv,
		})
	}
	if b.Memory == nil {
		return
	}
	if c.host.MemoryMCPURL == "" {
		// Better no memory than an address that only resolves inside a container: the
		// runtime fails a turn whose memory server it cannot reach.
		b.Memory = nil
		return
	}
	b.Memory = &BriefMemory{MCPURL: c.host.MemoryMCPURL, APIKeyEnv: b.Memory.APIKeyEnv}
}

// hostRun is one turn running on this host. The relay, the accounting and the bookkeeping
// are turnRun's — only the transport differs — so this holds one and adds a process.
type hostRun struct {
	r *turnRun
	// encoded is the brief, already base64'd, exactly as a task spec would carry it.
	encoded string
	bundles []skills.Bundle
	// servers is the MCP servers the profile granted the assistant. Their tokens go into the
	// child's environment directly, because there is no node to resolve the secrets.
	servers []mcp.Server
	// provider is where this turn's requests go and which variable its credential lands in.
	provider *BriefProvider
	// credOwner is whose credential the turn spends (profiles.Choice.CredentialOwner).
	credOwner string
	// memoryKeyEnv is the variable the memory server's bearer has to land in, taken from
	// the brief this turn actually carries rather than from the constant it was built from:
	// a brief that names one variable and an environment that sets another is a failed turn.
	memoryKeyEnv string
	// devEnv is extra environment the TEST-ONLY dev source asked for. Empty for every real
	// source, exactly as on a task spec.
	devEnv map[string]string
	// menu is the playbooks this turn may delegate to. It is both what the brief showed the
	// model and what the turn's token will accept, because they are the same list.
	menu []DelegablePlaybook
	// token is this turn's authority to delegate, minted on start and revoked when it ends.
	token string
	// model, effort, instruction, memoryURL and pullRequest are what a chat-host turn needs
	// that a runtime would have read out of the brief. See chathost.go.
	model, effort, instruction, memoryURL string
	pullRequest                           bool
	// githubRead is a routine's turn, which reads GitHub as its owner (githubread.go).
	githubRead bool
	// who is the person a chat-host turn counts against; login is whose credential it may
	// spend, empty when no person is signed in.
	who, login string
}

// run starts the runtime, relays what it says, and records how it ended. Like turnRun.run it
// posts its own failures and returns nothing.
func (h *hostRun) run(ctx context.Context) {
	r := h.r
	c := r.c

	// A host turn has no task for another conductor to find it by. Its lease is how a
	// restart elsewhere tells it from one that died.
	c.acquire(ctx, turnLease(r.turn.ID))
	defer c.release(ctx, turnLease(r.turn.ID))

	jail, err := hostJail(c.host.StateDir, r.turn.ID)
	if err != nil {
		c.logger.ErrorContext(ctx, "preparing a host turn's directory failed",
			"turn_id", r.turn.ID, "error", err)
		h.giveUp(ctx, hostFailedToStart)
		return
	}
	defer func() {
		if err := os.RemoveAll(jail.dir); err != nil {
			c.logger.WarnContext(ctx, "removing a host turn's directory failed",
				"turn_id", r.turn.ID, "dir", jail.dir, "error", err)
		}
	}()

	// The skills, where hostBrief told the runtime they would be.
	for _, b := range h.bundles {
		if err := b.WriteUnder(filepath.Join(jail.home, hostSkillsDir)); err != nil {
			c.logger.ErrorContext(ctx, "writing a host turn's skills failed",
				"turn_id", r.turn.ID, "error", err)
			h.giveUp(ctx, hostFailedToStart)
			return
		}
	}

	env, err := h.env(ctx, jail)
	if err != nil {
		// The reason names a provider and a missing credential, which is an operator's
		// business and not the chat's.
		c.logger.ErrorContext(ctx, "a host turn has no credential to spend",
			"turn_id", r.turn.ID, "provider", h.provider.ID, "error", err)
		said := hostNoCredential
		var stale mcpTokenStaleError
		if errors.As(err, &stale) {
			said = fmt.Sprintf(hostMCPTokenStale, stale.server)
		}
		h.giveUp(ctx, said)
		return
	}

	link, err := listenHost(jail.sock)
	if err != nil {
		c.logger.ErrorContext(ctx, "listening for a host turn's messages failed",
			"turn_id", r.turn.ID, "sock", jail.sock, "error", err)
		h.giveUp(ctx, hostFailedToStart)
		return
	}

	// A cancel of its own, so something outside the turn loop can stop this turn without
	// stopping the conductor: a chat deleted while its agent is still talking.
	//
	// And a DEADLINE, because nothing else bounds an assistant turn: there is no container
	// and, by default, no step cap. It is the same context, so a turn that runs out of time
	// is stopped exactly as a cancelled one is — SIGTERM, then hostGrace to say what it
	// managed — and only the sentence afterwards differs.
	// A warm turn's inbox, in its jail, before the runtime starts so it never dials a socket
	// that is not there yet. Without one the turn exits as soon as it has answered.
	limit := r.job.assistantTimeout()
	var inbox *hostInbox
	if c.host.Warm > 0 {
		if inbox, err = listenHostInbox(jail); err != nil {
			c.logger.WarnContext(ctx, "opening a host turn's inbox failed; it will not stay warm",
				"turn_id", r.turn.ID, "error", err)
			inbox = nil
		} else {
			defer func() {
				c.clearHostWarm(r.sess.ID, inbox)
				inbox.close()
			}()
			env = append(env,
				hostInboxSockEnv+"="+inbox.path,
				hostWarmSecondsEnv+"="+strconv.Itoa(int(c.host.Warm.Round(time.Second).Seconds())))
			// The wall clock bounds the work, not the wait: a turn that answered in a minute
			// and then waited its window out has not run out of time.
			limit += c.host.Warm
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()

	// The turn's authority to delegate, for exactly as long as the turn. Revoked below
	// whatever happens: a token that outlived its turn would be a way to start tasks in a
	// conversation nobody is having.
	if h.token != "" {
		defer c.revokeTurnToken(h.token)
	}

	name, args := c.host.command(jail)
	cmd := exec.CommandContext(runCtx, name, args...)
	cmd.Dir = jail.work
	cmd.Env = env
	// SIGTERM and not a kill: the runtime forwards it to the harness, which is what lets a
	// cancelled turn still say what it managed. WaitDelay is the backstop for a child that
	// ignores it.
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	if c.host.isolated() {
		// Inside a sandbox the runtime is not this process's child but bwrap's, and bwrap is
		// the init of a PID namespace of its own, which ignores a SIGTERM from outside. So the
		// turn gets a process group, and the signal goes to the group: the runtime still hears
		// it directly and still says what it managed.
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) }
	}
	cmd.WaitDelay = hostGrace
	// The harness's own diagnostics. They are the only trace a host turn leaves — there is
	// no task log to read afterwards — so they go to this process's log.
	stderr, err := cmd.StderrPipe()
	if err != nil {
		link.close()
		c.logger.ErrorContext(ctx, "a host turn's stderr could not be piped",
			"turn_id", r.turn.ID, "error", err)
		h.giveUp(ctx, hostFailedToStart)
		return
	}

	// Registered BEFORE the fork, not after it. A cancel that arrives in between — a chat
	// deleted the moment after it was written to — would otherwise find nothing to stop and
	// leave a turn running that nobody is waiting for. Cancelling a CommandContext that has
	// not started yet makes Start fail, which is the outcome we want.
	c.registerHost(r.ref, cancel)
	defer c.unregisterHost(r.ref)

	if err := cmd.Start(); err != nil {
		link.close()
		c.logger.ErrorContext(ctx, "starting a host turn's runtime failed",
			"turn_id", r.turn.ID, "node", c.host.node(), "entry", c.host.Entry, "error", err)
		h.giveUp(ctx, hostFailedToStart)
		return
	}
	c.logger.InfoContext(ctx, "host turn started", "turn_id", r.turn.ID, "session_id", r.sess.ID,
		"playbook", r.job.name, "pid", cmd.Process.Pid, "source", r.src.Kind(),
		"since_intake_ms", time.Since(r.startedAt).Milliseconds())

	// stderr is drained to EOF before Wait, because Wait closes the pipe; and the link is
	// closed once the child is gone, because that is what ends the relay loop below.
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		h.logStderr(ctx, stderr)
	}()
	waited := make(chan error, 1)
	go func() {
		<-drained
		err := cmd.Wait()
		link.close()
		waited <- err
	}()

	// The relay. Every message the runtime sent has been read by the time this loop ends:
	// the runtime awaits each `podium-runner message` before it exits, so the connections
	// are finished before the child is.
	for ev := range link.events {
		if ev.Kind != hostKindMessage {
			continue
		}
		if ev.Type == MsgAccounting {
			r.readAccounting(ctx, acctFromMessage, []byte(ev.Text))
			continue
		}
		if ev.Type == MsgHeartbeat {
			// The watchdog watches tasks; a host turn's liveness is this socket.
			continue
		}
		r.noteFirstMessage()
		r.deliver(ctx, ev.Type, ev.Text, ev.Attachments)
		if inbox != nil && ev.Type == OutFinal {
			// Answered, and still up: the conversation's next message is written into it.
			c.setHostWarm(r.sess.ID, inbox)
		}
	}

	waitErr := <-waited
	// Why it stopped, when stopping was not its own idea. A deadline is NOT a cancellation:
	// nobody asked for this turn to end, so it is a failure and the conversation is told
	// why — whereas a cancel is somebody's own decision and needs no explaining to them.
	stopped := runCtx.Err() != nil
	timedOut := errors.Is(runCtx.Err(), context.DeadlineExceeded)
	cancelled := stopped && !timedOut
	if bad := link.unreadable(); len(bad) > 0 {
		c.logger.WarnContext(ctx, "a host turn's event socket carried lines this process could not read",
			"turn_id", r.turn.ID, "errors", bad)
	}

	// A cancelled turn still has to be written down, and the context it was cancelled with
	// cannot write anything: every store call and every post on it fails. A task turn can
	// leave the row alone because the recovery pass resumes it from its task; a HOST turn
	// has no task and died with this process, so if this does not record it, nothing does
	// until the next start finds an orphan.
	done := ctx
	if stopped {
		var stop context.CancelFunc
		done, stop = context.WithTimeout(context.WithoutCancel(ctx), hostRecordGrace)
		defer stop()
	}

	r.flushProgress(done)

	status := hostOutcome(cmd.ProcessState.ExitCode(), cancelled)
	if timedOut {
		// Not cancelled: a turn nobody stopped, which did not finish. The row says failed
		// whether or not it managed an answer, because the process had to be killed.
		status = store.TurnFailed
		// The sentence, though, only goes out when there is no answer above it. A turn that
		// answered and then would not exit has a complete answer and a process problem, and
		// telling the reader "anything above this is incomplete" under a good answer is the
		// same lie the delegation prompt refuses to tell: it denies something they can see.
		if r.said() {
			c.logger.WarnContext(done, "a host turn answered and then ran out of time before "+
				"its runtime exited; the answer stands and the row says failed",
				"turn_id", r.turn.ID, "timeout", r.job.assistantTimeout())
		} else {
			c.post(done, r.src, r.ref, Outbound{Type: OutFailure, Text: fmt.Sprintf(
				hostTimedOut, r.job.assistantTimeout())})
		}
	}
	c.noteRefusal(done, r.turn.Backend.Provider, r.answer(), status == store.TurnFailed)
	if status != store.TurnSucceeded {
		c.logger.WarnContext(done, "a host turn did not succeed", "turn_id", r.turn.ID,
			"exit_code", cmd.ProcessState.ExitCode(), "status", status, "error", waitErr)
	}
	// The runtime says its own piece on every failure it can report, and says "the turn
	// ended without an answer" when it has nothing else. Silence means not even that
	// arrived — and the placeholder above it reads "working on it", which is what somebody
	// would otherwise be left looking at for ever.
	if !r.said() {
		c.post(done, r.src, r.ref, Outbound{Type: OutFailure, Text: hostSaidNothing})
	}
	// Whatever this turn started and the conversation has not been told about. Last, so it
	// follows the turn's own words rather than pre-empting them — which is the whole reason
	// the line is held rather than said inside the tool call.
	// The model-written name of the conversation. A host turn has no node collecting
	// artifacts, so it is read off the jail here, before the deferred cleanup removes it.
	// Same file the task path receives as an artifact; only the pickup differs.
	if status == store.TurnSucceeded {
		h.applyChatTitle(done, jail)
	}
	c.sayAnnouncementsFor(done, r.turn.ID)
	r.finish(done, status)
}

// hostArtifactsSubdir is where the runtime writes its own files inside a host turn's
// workspace. The task path has AutoArtifactDir, an absolute path in the container; a host
// turn works out of a jail, so the same directory is relative to jail.work.
const hostArtifactsSubdir = ".podium/artifacts"

// applyChatTitle names the conversation from the file the first turn wrote. Missing is the
// normal case and not an error: only a first turn is asked for a title, and only a source
// that can be renamed has anywhere to put one.
func (h *hostRun) applyChatTitle(ctx context.Context, jail hostPaths) {
	r := h.r
	namer, ok := r.src.(autoTitler)
	if !ok {
		return
	}
	path := filepath.Join(jail.work, hostArtifactsSubdir, chatTitleArtifact)
	raw, err := os.ReadFile(path) //nolint:gosec // a path this process built and owns
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			r.c.logger.WarnContext(ctx, "reading the chat title failed",
				"turn_id", r.turn.ID, "path", path, "error", err)
		}
		return
	}
	// The same bound the task path reads under: a title is one short line, and anything
	// larger is a runaway file rather than a name.
	if len(raw) > 4<<10 {
		raw = raw[:4<<10]
	}
	if err := namer.SetAutoTitle(ctx, r.ref, string(raw)); err != nil {
		r.c.logger.WarnContext(ctx, "naming the chat from the turn failed",
			"ref", r.ref, "error", err)
	}
}

// giveUp posts one sentence and fails the turn. It is for the failures that happen before
// the runtime is running and can speak for itself.
func (h *hostRun) giveUp(ctx context.Context, say string) {
	h.r.c.post(ctx, h.r.src, h.r.ref, Outbound{Type: OutFailure, Text: say})
	h.r.finish(ctx, store.TurnFailed)
}

// env is the child's whole environment, built from empty.
//
// Inheriting this process's would hand a model the Podium API token, the agent database URL
// and everything else podium-agent was started with, in a turn that has no container around
// it. So the list below is the entire environment a host turn gets, and every entry in it is
// here for a stated reason.
func (h *hostRun) env(ctx context.Context, jail hostPaths) ([]string, error) {
	c := h.r.c
	// The credential the turn was decided to spend: its person's own, or the global one.
	var key string
	var err error
	if h.credOwner != "" && c.host.PersonalCredential != nil {
		key, err = c.host.PersonalCredential(ctx, h.credOwner, h.provider.ID)
	} else {
		key, err = c.host.Credential(ctx, h.provider.ID)
	}
	if err != nil {
		return nil, err
	}
	if key == "" {
		return nil, fmt.Errorf("no credential is stored for %s", h.provider.ID)
	}

	env := []string{
		// The harness is found on PATH, and so are node's own child processes.
		"PATH=" + hostPATH(),
		// A HOME of its own: the harness reads its global configuration and skills from
		// under $HOME, and with the operator's HOME that would be the operator's own.
		"HOME=" + jail.home,
		"TMPDIR=" + jail.tmp,
		hostEventsSockEnv + "=" + jail.sock,
		hostRunnerPathEnv + "=" + c.host.Runner,
		BriefEnv + "=" + h.encoded,
		h.provider.APIKeyEnv + "=" + key,
	}
	if h.token != "" {
		// The token, and only the token: the address it is used against is in the brief,
		// where a document can carry it, and the token is not.
		env = append(env, TurnTokenEnv+"="+h.token)
	}
	if h.memoryKeyEnv != "" && c.host.MemoryAPIKey != "" {
		env = append(env, h.memoryKeyEnv+"="+c.host.MemoryAPIKey)
	}
	// The same rule the brief promised the variable by: only a server with a secret has one.
	for _, srv := range h.servers {
		if srv.TokenSecretVersion == 0 {
			continue
		}
		token, err := c.mcpToken(ctx, srv)
		if err != nil {
			return nil, err
		}
		env = append(env, mcp.TokenEnv(srv.Name)+"="+token)
	}
	// Last, so a dry run can be driven without any of the above being reachable.
	for k, v := range h.devEnv {
		env = append(env, k+"="+v)
	}
	return env, nil
}

// logStderr copies the runtime's diagnostics into the conductor's log, one line at a time.
func (h *hostRun) logStderr(ctx context.Context, pipe io.Reader) {
	sc := bufio.NewScanner(pipe)
	sc.Buffer(make([]byte, 0, 4096), hostMaxLine)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		h.r.c.logger.WarnContext(ctx, "host turn runtime", "turn_id", h.r.turn.ID, "line", line)
	}
}

// hostOutcome maps the runtime's exit onto a turn status. The runtime's codes are its
// external contract — 0 finished, 2 the brief was unusable, 3 out of turns, 4 the harness or
// the API failed — and it reports the last three in its own words as a final, so nothing
// here needs to distinguish them.
func hostOutcome(exitCode int, cancelled bool) string {
	switch {
	case cancelled:
		return store.TurnCancelled
	case exitCode == 0:
		return store.TurnSucceeded
	default:
		return store.TurnFailed
	}
}

// hostPaths is one turn's jail: a directory nothing else writes into, removed when the turn
// ends.
type hostPaths struct {
	dir  string
	home string
	work string
	tmp  string
	sock string
}

// hostJail makes the directories a host turn runs in.
//
// The socket's path is the constraint: AF_UNIX has room for about a hundred bytes, so a
// StateDir deep enough to overflow it falls back to the OS temp directory rather than
// failing a turn over a path length.
func hostJail(stateDir, turnID string) (hostPaths, error) {
	root := stateDir
	if root == "" {
		root = os.TempDir()
	}
	dir, err := os.MkdirTemp(root, "turn-"+turnID+"-")
	if err != nil {
		return hostPaths{}, err
	}
	if len(filepath.Join(dir, "events.sock")) > hostSockPathMax {
		_ = os.RemoveAll(dir)
		if dir, err = os.MkdirTemp("", "podium-turn-"); err != nil {
			return hostPaths{}, err
		}
	}
	p := hostPaths{
		dir:  dir,
		home: filepath.Join(dir, "home"),
		work: filepath.Join(dir, "work"),
		tmp:  filepath.Join(dir, "tmp"),
		sock: filepath.Join(dir, "events.sock"),
	}
	for _, d := range []string{p.home, p.work, p.tmp} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			_ = os.RemoveAll(dir)
			return hostPaths{}, err
		}
	}
	return p, nil
}

// hostLink is the conductor's end of one host turn's event socket. It is the node's
// runnerLink with the parts a host does not have taken out: no artifacts to collect, no
// started or exited events to reconcile against a Docker API, and one turn per listener.
//
// It accepts more than one connection for the same reason the node's does: every
// `podium-runner message` is a new process dialling in.
type hostLink struct {
	ln     *net.UnixListener
	events chan hostEvent
	conns  sync.WaitGroup
	once   sync.Once

	mu   sync.Mutex
	errs []error
}

// bad records a line that could not be read. They are reported once, when the turn ends: a
// reader goroutine has no context and no turn id, and a log line per malformed byte would
// bury the turn's own messages.
func (l *hostLink) bad(err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.errs) < 8 {
		l.errs = append(l.errs, err)
	}
}

// unreadable is what the socket could not read, for the log at the end of the turn.
func (l *hostLink) unreadable() []error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.errs
}

// hostEvent is the fields of the runner's newline-JSON protocol that a host turn uses.
// Unknown kinds decode into it and are ignored.
type hostEvent struct {
	Kind        string   `json:"kind"`
	Type        string   `json:"type"`
	Text        string   `json:"text"`
	Attachments []string `json:"attachments"`
}

func listenHost(sock string) (*hostLink, error) {
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		return nil, err
	}
	l := &hostLink{ln: ln, events: make(chan hostEvent, 16)}
	go l.serve()
	return l, nil
}

// serve accepts until close sets a deadline that expires with the queue empty. It owns the
// listener's own Close, because the drain in close only works if nothing shuts the socket
// from underneath it.
func (l *hostLink) serve() {
	defer func() {
		_ = l.ln.Close()
		l.conns.Wait()
		close(l.events)
	}()
	for {
		conn, err := l.ln.Accept()
		if err != nil {
			// Past the drain deadline, Accept reports the timeout without trying accept(2),
			// so a connection still queued is not in hand yet. Take what is there first.
			if errors.Is(err, os.ErrDeadlineExceeded) {
				for _, conn := range l.queued() {
					l.read(conn)
				}
			}
			return
		}
		l.read(conn)
	}
}

// queued accepts every connection already waiting on the listener, without waiting for more.
// The listener's descriptor is non-blocking, so accept(2) on it returns EAGAIN once the
// queue is empty.
func (l *hostLink) queued() []net.Conn {
	rc, err := l.ln.SyscallConn()
	if err != nil {
		return nil
	}
	var out []net.Conn
	for {
		var nfd int
		var aerr error
		if err := rc.Control(func(fd uintptr) {
			// ForkLock, so a child started in between cannot inherit the descriptor before
			// it is close-on-exec: the same dance syscall.Accept's callers in net do.
			syscall.ForkLock.RLock()
			nfd, _, aerr = syscall.Accept(int(fd))
			if aerr == nil {
				syscall.CloseOnExec(nfd)
			}
			syscall.ForkLock.RUnlock()
		}); err != nil || aerr != nil {
			return out
		}
		f := os.NewFile(uintptr(nfd), "host-event")
		conn, err := net.FileConn(f)
		_ = f.Close()
		if err != nil {
			return out
		}
		out = append(out, conn)
	}
}

// read relays one connection's events until it closes.
func (l *hostLink) read(conn net.Conn) {
	l.conns.Add(1)
	go func() {
		defer l.conns.Done()
		defer func() { _ = conn.Close() }()
		sc := bufio.NewScanner(conn)
		sc.Buffer(make([]byte, 0, 4096), hostMaxLine)
		for sc.Scan() {
			var ev hostEvent
			if err := json.Unmarshal(sc.Bytes(), &ev); err != nil {
				// A line this process cannot read is a bug in the runner, not a failed
				// turn. The turn's own messages are what matter and they keep coming.
				l.bad(fmt.Errorf("undecodable event: %w", err))
				continue
			}
			l.events <- ev
		}
		// A line past hostMaxLine ends the scan silently, which would lose a message
		// and say nothing about it. podium-runner refuses one that long, so this means
		// something else is writing to the socket.
		if err := sc.Err(); err != nil {
			l.bad(err)
		}
	}()
}

// close stops accepting. The events channel closes once the connections already open have
// been drained, which is what ends the relay loop.
// close stops the link, after draining whatever the runtime sent that this process has not
// accepted yet.
//
// It sets a deadline rather than closing the listener, and that is the whole of it. A message
// is one dial, one write and one close: `podium-runner message` returns as soon as the bytes
// are in the socket buffer, not when this process has read them. The accounting is the LAST
// thing a turn says and it is said microseconds before the runtime exits, so its connection
// can still be sitting unaccepted in the listener's queue when cmd.Wait returns and this is
// called — and closing the listener there discards it. The turn is then recorded with no
// num_turns and no cost_usd, which is a hole in the accounting and, on a loaded machine, an
// intermittent one.
//
// The child is gone by the time this runs, so nothing new can arrive and the wait is bounded
// by what is already queued. It is paid once, after the answer has already been posted.
func (l *hostLink) close() {
	l.once.Do(func() { _ = l.ln.SetDeadline(time.Now().Add(hostDrainGrace)) })
}

// registerHost records a host turn's cancel, so something outside the turn loop can stop it:
// a chat being deleted while its agent is still talking.
func (c *Conductor) registerHost(ref string, cancel func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.hostRuns == nil {
		c.hostRuns = map[string]func(){}
	}
	c.hostRuns[ref] = cancel
	if at, ok := c.earlyStops[ref]; ok {
		delete(c.earlyStops, ref)
		if time.Since(at) < earlyStopTTL {
			cancel()
		}
	}
}

func (c *Conductor) unregisterHost(ref string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.hostRuns, ref)
}

// CancelHostTurn stops the host turn answering ref and reports whether there was one. A task
// turn is cancelled through the control plane instead; this is the half of that story that
// never had a task to cancel.
func (c *Conductor) CancelHostTurn(ref string) bool {
	c.mu.Lock()
	cancel := c.hostRuns[ref]
	c.mu.Unlock()
	if cancel == nil {
		return false
	}
	cancel()
	return true
}

// earlyStopTTL is how long a Stop for a turn that has not registered yet is remembered. The
// gap it covers is the turn row being written and the turn taking its stop, which is
// milliseconds; a Stop older than this belongs to nothing that will still start.
const earlyStopTTL = 30 * time.Second

// stopHostTurnSoon stops the host turn answering ref, or, when that turn is recorded as
// running but has not registered yet, remembers the Stop so registerHost applies it. stopped
// is a turn stopped now; deferred is a Stop remembered for a turn that has yet to register
// here. Only a caller that has just read the turn as
// running should use it: a ref nobody will register is simply forgotten after earlyStopTTL.
func (c *Conductor) stopHostTurnSoon(ref string) (stopped, deferred bool) {
	if c.CancelHostTurn(ref) {
		return true, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if cancel := c.hostRuns[ref]; cancel != nil {
		// Registered between the two locks.
		cancel()
		return true, false
	}
	if c.earlyStops == nil {
		c.earlyStops = map[string]time.Time{}
	}
	now := time.Now()
	for r, at := range c.earlyStops {
		if now.Sub(at) >= earlyStopTTL {
			delete(c.earlyStops, r)
		}
	}
	c.earlyStops[ref] = now
	return false, true
}

// DefaultHostMaxTurns is how many host turns run at once when nothing says otherwise.
//
// A host turn is a `node` process on the conductor's own machine, so the ceiling is this
// host's, not the fleet's. It mattered less when only the web chat was answered here —
// that is bounded by people at keyboards — and matters now that a Slack thread is too,
// where a busy channel decides how many conversations exist.
const DefaultHostMaxTurns = 4

// acquireHostSlot waits for one of the concurrency slots and returns the function that
// gives it back. ok is false only when the conductor is stopping, in which case nothing was
// taken and there is nothing to release.
//
// A conversation that waits here has already had its placeholder posted, so what a human
// sees is 👀 working… for longer rather than silence — and the wait costs no source API
// calls and no model tokens, because the slot is taken before either is spent.
func (c *Conductor) acquireHostSlot(ctx context.Context) (func(), bool) {
	select {
	case c.hostSlots <- struct{}{}:
		return func() { <-c.hostSlots }, true
	default:
	}
	c.metrics.HostTurnsQueued.Inc()
	// A conversation that is only waiting for its next message gives its slot to one that
	// has work. The slot frees once that turn has exited, which the select below waits for.
	c.evictIdleHost()
	select {
	case c.hostSlots <- struct{}{}:
		return func() { <-c.hostSlots }, true
	case <-ctx.Done():
		return func() {}, false
	}
}
