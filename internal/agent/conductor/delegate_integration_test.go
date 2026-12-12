//go:build integration

package conductor_test

// Delegation, end to end: a host turn that starts a task, and the conversation that owns it.
//
// The fake runtime here is the same re-executed test binary as host_integration_test.go, and
// what it does is what the real MCP server does — read the brief's delegation block, POST to
// TurnService over Connect's JSON protocol with the turn's token in a header, poll until the
// task is terminal, and report what happened. It speaks HTTP rather than importing anything,
// so what these tests exercise is the wire: the token, the header, the codes, the JSON.
//
// What they cannot exercise is opencode deciding to call the tool. That is the one hop with
// no test on this side of the process boundary, and it is why the MCP surface has its own
// suite in agent/runtime/src/mcp.test.ts.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/podium-ade/podium/internal/agent/api"
	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/conductor/fakesource"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
	"github.com/podium-ade/podium/internal/proto/podium/agent/v1/agentv1connect"
	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/pkg/spec"
)

// The fake runtime's delegation knobs. Not PODIUM_*, for the reason host_integration_test.go
// gives: deploy/env_test.go holds every PODIUM_ name to being documented or excused.
const (
	// hostFakeDelegateEnv is "<playbook>|<instruction>": what the turn should ask for.
	hostFakeDelegateEnv = "CONDUCTOR_TEST_DELEGATE"
	// hostFakePollEnv makes the fake poll until the delegation is terminal before it
	// answers, which is what an agent that waits for its task looks like.
	hostFakePollEnv = "CONDUCTOR_TEST_DELEGATE_POLL"
	// hostFakeFollowUpEnv is a follow-up's text. The fake lists the conversation's
	// delegations and injects the text into the first one instead of delegating, which is
	// what the prompt tells an assistant to do with "actually, also…".
	hostFakeFollowUpEnv = "CONDUCTOR_TEST_FOLLOW_UP"
	// hostFakeReleaseEnv makes the fake release the first preview its brief lists, which is
	// what the prompt tells an assistant to do with "I'm done".
	hostFakeReleaseEnv = "CONDUCTOR_TEST_RELEASE_PREVIEW"
)

// delegateReport is what the fake runtime says as its answer, so a test can assert on what
// the wire actually did rather than on what it hopes happened.
type delegateReport struct {
	URL      string `json:"url"`
	TokenSet bool   `json:"token_set"`
	// Token is the turn's actual token. A REAL runtime would never report one — it is a
	// bearer for somebody's conversation — and the fake does exactly so that a test can
	// present it again after the turn has ended and watch it be refused.
	Token      string   `json:"token"`
	Menu       []string `json:"menu"`
	RunsOnHost bool     `json:"runs_on_host"`
	Status     int      `json:"status"`
	Code       string   `json:"code"`
	Message    string   `json:"message"`
	ID         string   `json:"id"`
	TaskID     string   `json:"task_id"`
	Final      string   `json:"final"`
	Progress   string   `json:"progress"`
	Polls      int      `json:"polls"`
	// Running is the ids the brief listed as already running in this conversation, and
	// Listed is what ListDelegations answered.
	Running []string `json:"running"`
	Listed  []string `json:"listed"`
	// Previews is the delegation ids the brief listed as still up.
	Previews []string `json:"previews"`
}

// hostFakeDelegate is the fake runtime's delegation half, called from hostFakeRuntime when
// hostFakeDelegateEnv is set. It returns the answer the turn should report.
func hostFakeDelegate(brief map[string]any) delegateReport {
	report := delegateReport{RunsOnHost: brief["runs_on"] == "host"}
	block, _ := brief["delegation"].(map[string]any)
	if block == nil {
		report.Message = "the brief carries no delegation block"
		return report
	}
	report.URL, _ = block["url"].(string)
	tokenEnv, _ := block["token_env"].(string)
	token := os.Getenv(tokenEnv)
	report.TokenSet = token != ""
	report.Token = token
	for _, p := range block["playbooks"].([]any) {
		entry, _ := p.(map[string]any)
		name, _ := entry["name"].(string)
		report.Menu = append(report.Menu, name)
	}
	running, _ := block["running"].([]any)
	for _, r := range running {
		entry, _ := r.(map[string]any)
		id, _ := entry["id"].(string)
		report.Running = append(report.Running, id)
	}

	previews, _ := block["previews"].([]any)
	for _, p := range previews {
		entry, _ := p.(map[string]any)
		id, _ := entry["delegation_id"].(string)
		report.Previews = append(report.Previews, id)
	}
	if os.Getenv(hostFakeReleaseEnv) != "" {
		if len(report.Previews) == 0 {
			report.Message = "no preview to release"
			return report
		}
		report.ID = report.Previews[0]
		status, body := turnCall(report.URL, token, "ReleasePreview", map[string]string{"id": report.ID})
		report.Status = status
		if status != http.StatusOK {
			report.Code, report.Message = connectError(body)
		}
		return report
	}

	if text := os.Getenv(hostFakeFollowUpEnv); text != "" {
		return hostFakeFollowUp(report, token, text)
	}

	playbook, instruction, _ := strings.Cut(os.Getenv(hostFakeDelegateEnv), "|")
	instruction, mode, _ := strings.Cut(instruction, "|")
	req := map[string]any{"playbook": playbook, "instruction": instruction}
	if mode == "ro" {
		req["read_only"] = true
	}
	status, body := turnCall(report.URL, token, "Delegate", req)
	report.Status = status
	if status != http.StatusOK {
		report.Code, report.Message = connectError(body)
		return report
	}
	var res struct {
		Delegation struct {
			ID     string `json:"id"`
			TaskID string `json:"taskId"`
			Status string `json:"status"`
		} `json:"delegation"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		report.Message = "undecodable Delegate response: " + err.Error()
		return report
	}
	report.ID = res.Delegation.ID
	report.TaskID = res.Delegation.TaskID

	if os.Getenv(hostFakePollEnv) == "" {
		return report
	}
	// Poll, as an agent does: until the task is terminal or the patience runs out.
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		report.Polls++
		status, body := turnCall(report.URL, token, "GetDelegation", map[string]string{"id": report.ID})
		if status != http.StatusOK {
			report.Code, report.Message = connectError(body)
			return report
		}
		var got struct {
			Delegation struct {
				Status    string `json:"status"`
				FinalText string `json:"finalText"`
				TaskID    string `json:"taskId"`
			} `json:"delegation"`
			Progress string `json:"progress"`
		}
		if err := json.Unmarshal(body, &got); err != nil {
			report.Message = "undecodable GetDelegation response: " + err.Error()
			return report
		}
		if got.Progress != "" {
			report.Progress = got.Progress
		}
		if got.Delegation.Status != "running" {
			report.Final = got.Delegation.FinalText
			report.Message = got.Delegation.Status
			report.TaskID = got.Delegation.TaskID
			return report
		}
		time.Sleep(100 * time.Millisecond)
	}
	report.Message = "the delegated task never finished"
	return report
}

// hostFakeFollowUp is a turn that adds to work already running: it lists the conversation's
// delegations and injects into the first, reporting what it saw and what the inject said.
func hostFakeFollowUp(report delegateReport, token, text string) delegateReport {
	status, body := turnCall(report.URL, token, "ListDelegations", map[string]string{})
	if status != http.StatusOK {
		report.Status = status
		report.Code, report.Message = connectError(body)
		return report
	}
	var listed struct {
		Delegations []struct {
			ID string `json:"id"`
		} `json:"delegations"`
	}
	if err := json.Unmarshal(body, &listed); err != nil {
		report.Message = "undecodable ListDelegations response: " + err.Error()
		return report
	}
	for _, d := range listed.Delegations {
		report.Listed = append(report.Listed, d.ID)
	}
	if len(report.Listed) == 0 {
		report.Message = "nothing to inject into"
		return report
	}
	report.ID = report.Listed[0]
	report.Status, body = turnCall(report.URL, token, "InjectDelegation", map[string]string{
		"id": report.ID, "text": text,
	})
	if report.Status != http.StatusOK {
		report.Code, report.Message = connectError(body)
	}
	return report
}

// turnCall is one Connect JSON call, exactly as agent/runtime/src/delegate.ts makes it.
func turnCall[V any](url, token, method string, body map[string]V) (int, []byte) {
	raw, err := json.Marshal(body)
	if err != nil {
		return 0, []byte(err.Error())
	}
	req, err := http.NewRequest(http.MethodPost,
		strings.TrimSuffix(url, "/")+"/podium.agent.v1.TurnService/"+method, bytes.NewReader(raw))
	if err != nil {
		return 0, []byte(err.Error())
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(api.TurnTokenHeader, token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, []byte(err.Error())
	}
	defer func() { _ = res.Body.Close() }()
	out, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return res.StatusCode, []byte(err.Error())
	}
	return res.StatusCode, out
}

func connectError(body []byte) (code, message string) {
	var doc struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return "", string(body)
	}
	return doc.Code, doc.Message
}

// turnAPI stands the TurnService up in front of a conductor, on its own listener, the way
// agent.go mounts it: no operator bearer, and a turn's token as the only credential.
func turnAPI(t *testing.T, cond *conductor.Conductor) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle(agentv1connect.NewTurnServiceHandler(api.NewTurnService(cond, quietLogger())))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

// delegated is the fake runtime's report, read back out of the host turn's answer.
func delegated(t *testing.T, records []fakesource.Record) delegateReport {
	t.Helper()
	finals := posts(records, conductor.OutFinal)
	require.NotEmpty(t, finals, "the host turn said nothing at all")
	var report delegateReport
	require.NoError(t, json.Unmarshal([]byte(finals[len(finals)-1].Text), &report),
		"the host turn's answer is not the fake runtime's report: %s", finals[len(finals)-1].Text)
	return report
}

func TestAHostTurnDelegatesAndTheConversationOwnsTheTask(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	// What the DELEGATED task says. This is the whole point of the feature: the container
	// does the work and the conversation hears about it.
	fake.events = func(taskID string) []*podiumv1.TaskEvent {
		return []*podiumv1.TaskEvent{
			messageEvent(taskID, 1, conductor.OutProgress, "running the tests"),
			messageEvent(taskID, 2, conductor.OutFinal, "opened #51 and the suite is green"),
		}
	}
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	// The address the turn will be told, set before any turn is built.
	host.TurnURL = turnAPI(t, r.cond).URL

	ev := inbound("C1/10.1", "make the tests pass")
	ev.Env = hostEnv(map[string]string{
		hostFakeDelegateEnv: "dogfood|fix the alignment and run the suite",
		hostFakePollEnv:     "1",
	})
	require.NoError(t, src.Send(context.Background(), ev))

	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})

	// ONE task, and it is the delegated one: the host turn itself never had a task.
	specs := fake.Specs()
	require.Len(t, specs, 1, "a host turn creates no task of its own, and delegated exactly one")

	report := delegated(t, src.Records())
	assert.True(t, report.RunsOnHost, "the brief must say where the turn is running")
	assert.True(t, report.TokenSet, "the token reaches the runtime through the environment")
	assert.Equal(t, host.TurnURL, report.URL)
	assert.Equal(t, []string{"coder", "desk", "dogfood", "general", "looker"}, report.Menu,
		"every playbook is delegable, the conversation's own included: running it as a task "+
			"is a container with a repository and a shell, which is the point")
	assert.Equal(t, http.StatusOK, report.Status)
	assert.NotEmpty(t, report.ID)
	assert.Equal(t, fake.TaskIDs()[0], report.TaskID)
	assert.Equal(t, "succeeded", report.Message, "the turn polled until the task was terminal")
	assert.GreaterOrEqual(t, report.Polls, 1)
	assert.Equal(t, "opened #51 and the suite is green", report.Final,
		"the task's answer is readable by the turn that asked for it")

	// The DELEGATED task's brief: the playbook's own, and with no delegation of its own —
	// which is what stops a delegated task delegating again.
	brief := decodeBrief(t, specs[0])
	assert.Equal(t, "dogfood", brief.Playbook.Name)
	assert.Equal(t, "fix the alignment and run the suite", brief.Instruction)
	assert.Nil(t, brief.Delegation, "a delegated task must not be able to delegate")
	assert.Empty(t, brief.RunsOn, "a delegated task runs in a container, like any other task")
	assert.NotEmpty(t, brief.Transcript, "the task gets the conversation it is working for")

	// The conversation heard all of it: the announcement, the task's progress, its answer.
	records := src.Records()
	texts := make([]string, 0, len(records))
	for _, rec := range records {
		texts = append(texts, rec.Text)
	}
	joined := strings.Join(texts, "\n")
	assert.Contains(t, joined, "Working on this in a `dogfood` task",
		"a container doing work somebody asked for must not be invisible")
	assert.Contains(t, joined, "fix the alignment", "the announcement says what was asked")
	assert.Contains(t, joined, "running the tests", "the task's progress reaches the conversation")
	assert.Contains(t, joined, "opened #51 and the suite is green")

	// And the row: the durable half, which is what owns the task after the turn is over.
	dlgs := delegationsOf(t, st, ev.SourceKey)
	require.Len(t, dlgs, 1)
	assert.Equal(t, store.TurnSucceeded, dlgs[0].Status)
	assert.Equal(t, "dogfood", dlgs[0].Playbook)
	assert.Equal(t, fake.TaskIDs()[0], dlgs[0].TaskID)
	assert.Equal(t, "opened #51 and the suite is green", dlgs[0].FinalText)
	assert.Equal(t, "C1/10.1", dlgs[0].TriggerRef)
	require.NotNil(t, dlgs[0].FinishedAt)
}

// TestAFollowUpInTheSameThreadReachesTheRunningTask is a Slack thread, where every message
// has a ref of its own: channel/thread/message. Scoping "this conversation" by that ref showed
// the second message nothing running, so the assistant started a second task beside the one
// it should have added to. Reported from pop-os, where a triage follow-up did exactly that.
func TestAFollowUpInTheSameThreadReachesTheRunningTask(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	host.TurnURL = turnAPI(t, r.cond).URL

	message := func(ts, text string, env map[string]string) conductor.InboundEvent {
		ev := inbound("C1/30.1/"+ts, text)
		ev.SourceKey = conductor.KindDev + ":C1:30.1"
		ev.Env = hostEnv(env)
		return ev
	}
	first := message("30.1", "users without the permission can still approve payments",
		map[string]string{hostFakeDelegateEnv: "dogfood|triage the approval permission"})
	require.NoError(t, src.Send(context.Background(), first))
	waitFor(t, 60*time.Second, "the first turn to delegate", func() bool {
		return turnStatus(st, first.SourceKey) == store.TurnSucceeded && len(fake.TaskIDs()) == 1
	})
	running := delegationsOf(t, st, first.SourceKey)
	require.Len(t, running, 1)
	require.Equal(t, store.TurnRunning, running[0].Status, "the task is held, so it is still running")

	second := message("30.2", "also they are still getting the email",
		map[string]string{hostFakeFollowUpEnv: "also they are still getting the email"})
	require.NoError(t, src.Send(context.Background(), second))
	waitFor(t, 60*time.Second, "the follow-up turn to answer", func() bool {
		return len(posts(src.Records(), conductor.OutFinal)) >= 2
	})

	report := delegated(t, src.Records())
	assert.Equal(t, []string{running[0].ID}, report.Running,
		"the follow-up's brief must list the task this thread already has running")
	assert.Equal(t, []string{running[0].ID}, report.Listed, "and ListDelegations must find it")
	assert.Equal(t, http.StatusOK, report.Status, "injecting into it is allowed: %s %s", report.Code, report.Message)
	assert.Len(t, fake.TaskIDs(), 1, "the follow-up started no second task")
	require.Len(t, fake.Injects(), 1)
	assert.Equal(t, running[0].TaskID, fake.Injects()[0].GetTaskId())
	assert.Equal(t, "also they are still getting the email", fake.Injects()[0].GetText())
}

func TestSayingDoneReleasesTheConversationsPreview(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	profile := testProfile(t)
	dogfood := profile.Playbooks["dogfood"]
	dogfood.Expose = &spec.Expose{TTL: spec.Duration(time.Hour)}
	profile.Playbooks["dogfood"] = dogfood
	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) {
		o.Host = host
		o.Profiles = profiles.NewLive(profile)
	})
	host.TurnURL = turnAPI(t, r.cond).URL

	message := func(ts string, env map[string]string) conductor.InboundEvent {
		ev := inbound("C1/40.1/"+ts, "build the dashboard")
		ev.SourceKey = conductor.KindDev + ":C1:40.1"
		ev.Env = hostEnv(env)
		return ev
	}
	first := message("40.1", map[string]string{hostFakeDelegateEnv: "dogfood|build the dashboard and serve it"})
	require.NoError(t, src.Send(context.Background(), first))
	var dlg store.Delegation
	waitFor(t, 60*time.Second, "the delegated task to finish", func() bool {
		if turnStatus(st, first.SourceKey) != store.TurnSucceeded {
			return false
		}
		dlgs := delegationsOf(t, st, first.SourceKey)
		if len(dlgs) != 1 || dlgs[0].Status == store.TurnRunning {
			return false
		}
		dlg = dlgs[0]
		return true
	})
	fake.SetPreview(dlg.TaskID, &podiumv1.TaskPreview{
		Via: "lan", Address: "192.168.1.201",
		Urls:      map[string]string{"web": "http://192.168.1.201:3000"},
		ExpiresAt: timestamppb.New(time.Now().Add(time.Hour)),
	})

	said := len(posts(src.Records(), conductor.OutFinal))
	done := message("40.2", map[string]string{hostFakeReleaseEnv: "1"})
	require.NoError(t, src.Send(context.Background(), done))
	waitFor(t, 60*time.Second, "the turn to answer", func() bool {
		return len(posts(src.Records(), conductor.OutFinal)) > said
	})

	report := delegated(t, src.Records())
	assert.Equal(t, []string{dlg.ID}, report.Previews, "the brief lists the preview this conversation left up")
	assert.Equal(t, http.StatusOK, report.Status, "releasing it is allowed: %s %s", report.Code, report.Message)
	assert.Equal(t, []string{dlg.TaskID}, fake.Releases())
}

// TestTheAnnouncementFollowsTheAssistantsOwnWords.
//
// Reported from a live chat: "Working on this in a `podium` task" arrived 769ms BEFORE the
// assistant's own sentence about what it was doing, so the container appeared to start
// talking about work nobody had asked for yet.
//
// The cause is in the harness and cannot be fixed there: `opencode --format json` reports a
// tool only once it has completed, so the runtime is still holding the text the model
// emitted before the call while the call's side effects are already in the conversation.
// Holding the announcement instead is what puts the two in the order a person reads them.
func TestTheAnnouncementFollowsTheAssistantsOwnWords(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	fake.events = func(taskID string) []*podiumv1.TaskEvent {
		return []*podiumv1.TaskEvent{
			messageEvent(taskID, 1, conductor.OutProgress, "reading the sidebar"),
			messageEvent(taskID, 2, conductor.OutFinal, "moved it"),
		}
	}
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	host.TurnURL = turnAPI(t, r.cond).URL

	// Delegate and stop, which is what the prompt now asks for.
	ev := inbound("C1/17.1", "move the agent section above workspace")
	ev.Env = hostEnv(map[string]string{
		hostFakeDelegateEnv: "dogfood|move the agent section above workspace",
	})
	require.NoError(t, src.Send(context.Background(), ev))

	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})
	waitFor(t, 60*time.Second, "the delegated task to answer", func() bool {
		return indexOfText(src.Records(), "moved it") >= 0
	})

	records := src.Records()
	announced := indexOfText(records, "Working on this in a `dogfood` task")
	spoke := indexOfText(records, "reading the sidebar")
	require.GreaterOrEqual(t, announced, 0, "the announcement was never said: %+v", records)
	require.GreaterOrEqual(t, spoke, 0, "the task said nothing: %+v", records)

	// The invariant, and the only ordering this can promise end to end: the announcement
	// introduces the task rather than trailing it.
	assert.Less(t, announced, spoke)

	// The other half — that it follows the assistant's own words — is whichever-comes-first
	// and cannot be asserted here: this fake synthesises a task's events inside CreateTask,
	// so the container "speaks" microseconds after being asked for, while a real one takes
	// seconds to pull an image. Blocking the fake until the turn ends would deadlock it,
	// because CreateTask is called from inside the turn's own tool call. The turn-ends-first
	// path is pinned by TestATurnEndingSaysWhatItStarted instead.
}

// indexOfText is the first record whose text contains want, or -1. Order is the whole point
// of the test above, so it asserts on positions rather than on presence.
func indexOfText(records []fakesource.Record, want string) int {
	for i, rec := range records {
		if strings.Contains(rec.Text, want) {
			return i
		}
	}
	return -1
}

// TestADelegatedTasksPullRequestIsLinkedToTheConversation.
//
// This is where a pull request now comes from. The assistant has no repository and no shell,
// so it opens none; the container it delegates to does. Reading only the TURN's final_text
// therefore looked in the one place the URL never appears — the assistant's own "the task is
// running" — and a conversation whose work was sitting in review carried no link at all.
func TestADelegatedTasksPullRequestIsLinkedToTheConversation(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	fake.events = func(taskID string) []*podiumv1.TaskEvent {
		return []*podiumv1.TaskEvent{
			// A bare #52 in the progress is deliberately not a link anything resolves, and
			// progress is not read for links either.
			messageEvent(taskID, 1, conductor.OutProgress, "opening #52"),
			messageEvent(taskID, 2, conductor.OutFinal,
				"Done: https://github.com/acme/api/pull/52/files is up for review."),
			// What it cost. The conductor used to drop this at Debug level, so a
			// conversation's whole bill went nowhere.
			accountingEvent(taskID, 3, 180, 4.5),
		}
	}
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	host.TurnURL = turnAPI(t, r.cond).URL

	// Deliberately NOT polling: the assistant delegates and stops, which is both what the
	// prompt now tells it to do and what isolates this test. A polling fake echoes the
	// task's final into its own answer, and then both answers name the same pull request —
	// harmless in production, because the insert is on-conflict-do-nothing, and noise here.
	ev := inbound("C1/16.1", "shrink the settings text")
	ev.Env = hostEnv(map[string]string{
		hostFakeDelegateEnv: "dogfood|shrink the sidebar Settings label",
	})
	require.NoError(t, src.Send(context.Background(), ev))

	// The turn first, because delegationsOf reads through the session and the session does
	// not exist until the turn has been accepted.
	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})
	waitFor(t, 60*time.Second, "the delegated task to be recorded finished", func() bool {
		dlgs := delegationsOf(t, st, ev.SourceKey)
		return len(dlgs) == 1 && dlgs[0].FinishedAt != nil
	})

	prs := src.PullRequests(ev.Ref)
	require.Len(t, prs, 1, "the pull request the DELEGATED task announced must reach the conversation")
	// Canonical: /files is dropped, so one pull request is one row however it was written.
	assert.Equal(t, "https://github.com/acme/api/pull/52", prs[0].URL)

	// And the turn's own answer named none, which is exactly why reading it alone was wrong.
	turn := turnOf(t, st, ev.SourceKey)
	assert.NotContains(t, turn.FinalText, "github.com")

	// The same argument for the money. The container is what spent it, so the delegation row
	// is where it has to land — the turn that asked recorded the assistant's pennies.
	dlgs := delegationsOf(t, st, ev.SourceKey)
	require.Len(t, dlgs, 1)
	require.NotNil(t, dlgs[0].CostUSD)
	assert.InDelta(t, 4.5, *dlgs[0].CostUSD, 1e-9)
	require.NotNil(t, dlgs[0].NumTurns)
	assert.Equal(t, 180, *dlgs[0].NumTurns)
	// And what ran it, recorded as the row was written rather than derived from the playbook
	// later, so editing the playbook cannot relabel what this task already cost.
	assert.Equal(t, "dogfood", dlgs[0].Playbook)
	assert.NotEmpty(t, dlgs[0].Backend.Model)
	assert.NotEmpty(t, dlgs[0].Backend.Provider)
}

func TestATurnMayNotDelegateToAPlaybookItWasNotOffered(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	host.TurnURL = turnAPI(t, r.cond).URL

	ev := inbound("C1/11.1", "do something clever")
	ev.Env = hostEnv(map[string]string{hostFakeDelegateEnv: "root-shell|rm -rf /"})
	require.NoError(t, src.Send(context.Background(), ev))

	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})

	report := delegated(t, src.Records())
	assert.Equal(t, http.StatusBadRequest, report.Status)
	assert.Equal(t, "invalid_argument", report.Code)
	assert.Contains(t, report.Message, "not offered to this turn")
	assert.Contains(t, report.Message, "root-shell")
	assert.Empty(t, fake.Specs(), "a playbook that was not offered starts nothing")
	assert.Empty(t, delegationsOf(t, st, ev.SourceKey), "and records nothing")
}

// TestATaskThatFailsAtPlacementIsTheTurnsToReport is a chat where the triage task failed on
// a secret nobody had set within milliseconds of being created. Delegate had already said
// "running", so the assistant promised findings under the failure, and the held "Working on
// this" line arrived after both.
func TestATaskThatFailsAtPlacementIsTheTurnsToReport(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	fake.queued = true
	fake.terminal = podiumv1.TaskStatus_TASK_STATUS_FAILED
	fake.reason = `secrets: missing secret "example.github_token"`
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	host.TurnURL = turnAPI(t, r.cond).URL

	ev := inbound("C1/12.1", "why is the deposit link blank")
	ev.Env = hostEnv(map[string]string{hostFakeDelegateEnv: "dogfood|triage the blank deposit link"})
	require.NoError(t, src.Send(context.Background(), ev))
	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})

	report := delegated(t, src.Records())
	assert.Equal(t, "failed_precondition", report.Code)
	assert.Contains(t, report.Message, "missing a credential (`example.github_token`)",
		"the turn is told why, so it can say so instead of promising results")
	dlgs := delegationsOf(t, st, ev.SourceKey)
	require.Len(t, dlgs, 1)
	assert.Equal(t, store.TurnFailed, dlgs[0].Status)
	for _, rec := range src.Records() {
		if rec.Type == conductor.OutFinal {
			continue // the turn's own answer, which quotes the reason
		}
		assert.NotContains(t, rec.Text, "Working on this", "nothing is working on it")
		assert.NotContains(t, rec.Text, "This bot is missing a credential",
			"the turn says it, not a second post beside it")
	}
}

func TestATokenIsRefusedOnceItsTurnIsOver(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = host })
	turns := turnAPI(t, r.cond)
	host.TurnURL = turns.URL

	ev := inbound("C1/12.1", "delegate once")
	ev.Env = hostEnv(map[string]string{hostFakeDelegateEnv: "dogfood|do the thing"})
	require.NoError(t, src.Send(context.Background(), ev))
	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})
	report := delegated(t, src.Records())
	require.Equal(t, http.StatusOK, report.Status, "the delegation itself worked")

	// The turn is over, so its authority is gone. This is the whole reason the token is
	// per-turn: a token that outlived its turn would let anything that ever read one start
	// tasks in somebody's conversation.
	require.NotEmpty(t, report.Token)
	status, body := turnCall(turns.URL, report.Token, "ListDelegations", map[string]string{})
	assert.Equal(t, http.StatusUnauthorized, status)
	code, message := connectError(body)
	assert.Equal(t, "unauthenticated", code)
	assert.Contains(t, message, "no turn is running")
}

func TestADelegatedTaskIsPickedUpAgainAfterARestart(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	fake.events = func(taskID string) []*podiumv1.TaskEvent {
		return []*podiumv1.TaskEvent{
			messageEvent(taskID, 1, conductor.OutFinal, "finished while nobody was watching"),
		}
	}
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	// A delegation left in flight by a conductor that died: a row saying running, and a
	// task on a node that does not care.
	ctx := context.Background()
	sess, err := st.UpsertSession(ctx, store.Session{
		SourceKind: conductor.KindDev, SourceKey: conductor.KindDev + ":C1:13.1", Profile: "podium", Playbook: "general",
	})
	require.NoError(t, err)
	turn, err := st.CreateTurn(ctx, sess.ID, "C1/13.1", testBackend())
	require.NoError(t, err)
	task := fakeTaskID(t, fake)
	dlg, err := st.CreateDelegation(ctx, store.NewDelegation{
		SessionID: sess.ID, TurnID: turn.ID, TriggerRef: "C1/13.1",
		Playbook: "dogfood", Instruction: "keep going",
	})
	require.NoError(t, err)
	require.NoError(t, st.SetDelegationTask(ctx, dlg.ID, task))

	// A conductor starting up finds it and takes over.
	startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = hostRuntime(t, "sk-test") })

	waitFor(t, 60*time.Second, "the resumed delegation to finish", func() bool {
		got, err := st.GetDelegation(context.Background(), dlg.ID)
		return err == nil && got.Status == store.TurnSucceeded
	})
	got, err := st.GetDelegation(ctx, dlg.ID)
	require.NoError(t, err)
	assert.Equal(t, "finished while nobody was watching", got.FinalText,
		"the answer reaches the conversation even though the turn that asked is long gone")

	joined := ""
	for _, rec := range src.Records() {
		joined += rec.Text + "\n"
	}
	assert.Contains(t, joined, "finished while nobody was watching")
}

func TestADelegationWhoseTaskNeverStartedIsFailedOnRecovery(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	ctx := context.Background()
	sess, err := st.UpsertSession(ctx, store.Session{
		SourceKind: conductor.KindDev, SourceKey: conductor.KindDev + ":C1:14.1", Profile: "podium", Playbook: "general",
	})
	require.NoError(t, err)
	turn, err := st.CreateTurn(ctx, sess.ID, "C1/14.1", testBackend())
	require.NoError(t, err)
	// Recorded, and the control plane never accepted the task: the row is all there is.
	dlg, err := st.CreateDelegation(ctx, store.NewDelegation{
		SessionID: sess.ID, TurnID: turn.ID, TriggerRef: "C1/14.1",
		Playbook: "dogfood", Instruction: "never started",
	})
	require.NoError(t, err)

	startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = hostRuntime(t, "sk-test") })

	waitFor(t, 30*time.Second, "the orphaned delegation to be failed", func() bool {
		got, err := st.GetDelegation(context.Background(), dlg.ID)
		return err == nil && got.Status == store.TurnFailed
	})
}

func TestDeletingAConversationStopsTheTasksItDelegated(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	ctx := context.Background()
	sess, err := st.UpsertSession(ctx, store.Session{
		SourceKind: conductor.KindDev, SourceKey: conductor.KindDev + ":C1:15.1", Profile: "podium", Playbook: "general",
	})
	require.NoError(t, err)
	turn, err := st.CreateTurn(ctx, sess.ID, "C1/15.1", testBackend())
	require.NoError(t, err)
	task := fakeTaskID(t, fake)
	dlg, err := st.CreateDelegation(ctx, store.NewDelegation{
		SessionID: sess.ID, TurnID: turn.ID, TriggerRef: "C1/15.1",
		Playbook: "dogfood", Instruction: "long job",
	})
	require.NoError(t, err)
	require.NoError(t, st.SetDelegationTask(ctx, dlg.ID, task))

	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = hostRuntime(t, "sk-test") })

	stopped, err := r.cond.CancelDelegationsForRef(ctx, "C1/15.1", "the chat was deleted")
	require.NoError(t, err)
	assert.Equal(t, 1, stopped)

	cancels := fake.Cancels()
	require.Len(t, cancels, 1, "the node is asked to stop the container, not just the row")
	assert.Equal(t, task, cancels[0].GetTaskId())
	assert.Contains(t, cancels[0].GetReason(), "deleted")
}

// fakeTaskID creates a task on the fake control plane directly, for a test that needs one a
// conductor did not start — a delegation left in flight by a process that died.
func fakeTaskID(t *testing.T, fake *fakePodium) string {
	t.Helper()
	res, err := fake.CreateTask(context.Background(), connect.NewRequest(&podiumv1.CreateTaskRequest{
		Spec: &podiumv1.TaskSpec{Image: "podium-agent-runtime:test"},
	}))
	require.NoError(t, err)
	return res.Msg.GetTask().GetId()
}

// delegationsOf is every delegation of a session's turns, for a test that knows the session
// by its source key.
func delegationsOf(t *testing.T, st *store.Store, sourceKey string) []store.Delegation {
	t.Helper()
	ctx := context.Background()
	sess, err := st.GetSessionByKey(ctx, sourceKey)
	require.NoError(t, err)
	turns, err := st.ListTurns(ctx, sess.ID, 50)
	require.NoError(t, err)
	var out []store.Delegation
	for _, turn := range turns {
		got, err := st.DelegationsForTurn(ctx, turn.ID)
		require.NoError(t, err)
		out = append(out, got...)
	}
	return out
}

// testBackend is what a turn ran on. These tests are about delegation and read none of it.
func testBackend() store.Backend {
	return store.Backend{Agent: "claude", Model: "claude-opus-5", Provider: "anthropic"}
}

// A playbook that does not say where it runs takes the saved default, and one that does
// keeps its own.
func TestATurnTakesTheSavedRunsOnUnlessItsPlaybookSays(t *testing.T) {
	ctx := context.Background()
	st := newStore(t)
	assert.Empty(t, conductor.PlacedForTest(ctx, st, profiles.Playbook{}).RunsOn, "nothing saved is the fleet's own nodes")

	require.NoError(t, st.PutSetting(ctx, profiles.RunsOnKey, profiles.RunsOn{RunsOn: "modal"}))
	assert.Equal(t, "modal", conductor.PlacedForTest(ctx, st, profiles.Playbook{}).RunsOn)
	assert.Equal(t, profiles.RunsOnNodes, conductor.PlacedForTest(ctx, st, profiles.Playbook{RunsOn: profiles.RunsOnNodes}).RunsOn)
}

// TestStartupRecoveryLeavesThisProcesssDelegationsAlone: the turn surface serves before Run's
// recovery finishes, and a delegation's row is written before its task. A row this process
// recorded after it started is in flight, not left behind by a dead one, and the startup pass
// must not fail it as "its task never was" — which let a second writer into a busy workspace.
func TestStartupRecoveryLeavesThisProcesssDelegationsAlone(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)
	r := startWith(t, st, fake, src, nil)

	ctx := context.Background()
	sess, err := st.UpsertSession(ctx, store.Session{SourceKind: conductor.KindDev, SourceKey: "C1/77.1", Playbook: "dogfood"})
	require.NoError(t, err)
	turn, err := st.CreateTurn(ctx, sess.ID, "C1/77.1", store.Backend{})
	require.NoError(t, err)
	// Recorded, its task not created yet: the moment between the row and CreateTask.
	dlg, err := st.CreateDelegation(ctx, store.NewDelegation{
		SessionID: sess.ID, TurnID: turn.ID, TriggerRef: "C1/77.1", Playbook: "dogfood", Instruction: "change it",
	})
	require.NoError(t, err)

	r.cond.RecoverAtStartupForTest(ctx)

	running, err := st.RunningDelegationsForSession(ctx, sess.ID)
	require.NoError(t, err)
	require.Len(t, running, 1, "a delegation this process just recorded is still running")
	assert.Equal(t, dlg.ID, running[0].ID)
}

// resumedDelegation records a delegation of session key's conversation whose task is running
// on the fake, then starts a conductor that resumes following it, as one does after a
// restart. It returns the conductor, the delegation, and a token for the turn that started it.
func resumedDelegation(
	t *testing.T, st *store.Store, fake *fakePodium, src *fakesource.Source, thread string, answered bool,
) (*running, store.Delegation, string) {
	t.Helper()
	ctx := context.Background()
	sess, err := st.UpsertSession(ctx, store.Session{
		SourceKind: conductor.KindDev, SourceKey: conductor.KindDev + ":C1:" + thread, Profile: "podium", Playbook: "general",
	})
	require.NoError(t, err)
	turn, err := st.CreateTurn(ctx, sess.ID, "C1/"+thread, testBackend())
	require.NoError(t, err)
	// The host turn that delegated is over; only its task is still up.
	require.NoError(t, st.FinishTurn(ctx, turn.ID, store.TurnSucceeded, nil, nil, "started a task"))
	task := fakeTaskID(t, fake)
	dlg, err := st.CreateDelegation(ctx, store.NewDelegation{
		SessionID: sess.ID, TurnID: turn.ID, TriggerRef: "C1/" + thread,
		Playbook: "dogfood", Instruction: "why is it racy?", ReadOnly: true,
	})
	require.NoError(t, err)
	require.NoError(t, st.SetDelegationTask(ctx, dlg.ID, task))
	if answered {
		require.NoError(t, st.SetDelegationAnswered(ctx, dlg.ID, true))
	}
	dlg, err = st.GetDelegation(ctx, dlg.ID)
	require.NoError(t, err)

	r := startWith(t, st, fake, src, func(o *conductor.Options) { o.Host = hostRuntime(t, "sk-test") })
	token, err := r.cond.MintTurnTokenForTest(sess.ID, turn.ID, "")
	require.NoError(t, err)
	return r, dlg, token
}

func delegationStatus(st *store.Store, id string) string {
	got, err := st.GetDelegation(context.Background(), id)
	if err != nil {
		return ""
	}
	return got.Status
}

// TestCancellingADelegatedTaskThatHasAnsweredReleasesIt: a task that has given its answer
// and is only waiting for a follow-up is told to stop waiting rather than cancelled, so it
// ends succeeded and the conversation is not told, under its answer, that it was cancelled.
func TestCancellingADelegatedTaskThatHasAnsweredReleasesIt(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	fake.events = func(taskID string) []*podiumv1.TaskEvent {
		return []*podiumv1.TaskEvent{messageEvent(taskID, 1, conductor.OutFinal, "Short answer: no.")}
	}
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	r, dlg, token := resumedDelegation(t, st, fake, src, "50.1", false)
	ctx := context.Background()
	waitFor(t, 30*time.Second, "the answer to be recorded on the row", func() bool {
		got, err := st.GetDelegation(ctx, dlg.ID)
		return err == nil && got.AnsweredAt != nil
	})

	_, err := r.cond.CancelDelegation(ctx, token, dlg.ID, "answered; the change goes to a writable task")
	require.NoError(t, err)
	waitFor(t, 30*time.Second, "the delegation to end", func() bool {
		return delegationStatus(st, dlg.ID) != store.TurnRunning
	})
	assert.Equal(t, store.TurnSucceeded, delegationStatus(st, dlg.ID))
	assert.Equal(t, []string{dlg.TaskID}, endWaits(fake.Injects()), "it was told to stop waiting")
	assert.Empty(t, fake.Cancels(), "and not cancelled")
	assert.Empty(t, posts(src.Records(), conductor.OutFailure), "and nothing says it was cancelled")
}

// TestAnAnsweredDelegationIsStillReleasedAfterARestart: a conductor that restarts after the
// answer was relayed resumes past it, so only the row tells it the task is waiting.
func TestAnAnsweredDelegationIsStillReleasedAfterARestart(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	r, dlg, token := resumedDelegation(t, st, fake, src, "51.1", true)
	ctx := context.Background()
	_, err := r.cond.CancelDelegation(ctx, token, dlg.ID, "")
	require.NoError(t, err)
	waitFor(t, 30*time.Second, "the delegation to end", func() bool {
		return delegationStatus(st, dlg.ID) != store.TurnRunning
	})
	assert.Equal(t, store.TurnSucceeded, delegationStatus(st, dlg.ID))
	assert.Equal(t, []string{dlg.TaskID}, endWaits(fake.Injects()))
	assert.Empty(t, fake.Cancels())
	assert.Empty(t, posts(src.Records(), conductor.OutFailure))
}

// TestCancellingADelegatedTaskStillWorkingCancelsIt: a task that has not answered is
// cancelled, and the conversation is told.
func TestCancellingADelegatedTaskStillWorkingCancelsIt(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	fake.terminal = podiumv1.TaskStatus_TASK_STATUS_CANCELLED
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	r, dlg, token := resumedDelegation(t, st, fake, src, "52.1", false)
	ctx := context.Background()
	_, err := r.cond.CancelDelegation(ctx, token, dlg.ID, "not needed any more")
	require.NoError(t, err)
	waitFor(t, 30*time.Second, "the delegation to end", func() bool {
		return delegationStatus(st, dlg.ID) != store.TurnRunning
	})
	assert.Equal(t, store.TurnCancelled, delegationStatus(st, dlg.ID))
	assert.Empty(t, endWaits(fake.Injects()))
	require.Len(t, fake.Cancels(), 1)
	assert.Equal(t, "not needed any more", fake.Cancels()[0].GetReason())
}

// TestAFollowUpSetsAnAnsweredDelegationWorkingAgain: once something is injected the task is
// working on it, so cancelling it then is a real cancel, after a restart too.
func TestAFollowUpSetsAnAnsweredDelegationWorkingAgain(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	fake.terminal = podiumv1.TaskStatus_TASK_STATUS_CANCELLED
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	r, dlg, token := resumedDelegation(t, st, fake, src, "53.1", true)
	ctx := context.Background()
	_, err := r.cond.InjectDelegation(ctx, token, dlg.ID, "now check the GitHub path too")
	require.NoError(t, err)
	got, err := st.GetDelegation(ctx, dlg.ID)
	require.NoError(t, err)
	assert.Nil(t, got.AnsweredAt, "a follow-up is new work")

	_, err = r.cond.CancelDelegation(ctx, token, dlg.ID, "")
	require.NoError(t, err)
	waitFor(t, 30*time.Second, "the delegation to end", func() bool {
		return delegationStatus(st, dlg.ID) != store.TurnRunning
	})
	assert.Equal(t, store.TurnCancelled, delegationStatus(st, dlg.ID))
	assert.Empty(t, endWaits(fake.Injects()))
	assert.Len(t, fake.Cancels(), 1)
}

// TestAFollowUpInjectedIntoADelegationMovesItToTheFollowUp: a follow-up is its own message,
// and once it is injected into a running task, everything that task says goes under it: its
// steps, its answer, and here its failure. The row records the move, so a conductor that
// resumes the delegation relays there too.
func TestAFollowUpInjectedIntoADelegationMovesItToTheFollowUp(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	fake.terminal = podiumv1.TaskStatus_TASK_STATUS_FAILED
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	r, dlg, _ := resumedDelegation(t, st, fake, src, "54.1", false)
	ctx := context.Background()
	waitFor(t, 30*time.Second, "the delegation to be followed", func() bool { return r.cond.FollowingForTest(dlg.ID) })
	followUp := "C1/54.1/54.7"
	// The follow-up's turn, over once it has injected (a running one with no process behind
	// it is what a restart leaves, and is failed as such).
	turn, err := st.CreateTurn(ctx, dlg.SessionID, followUp, testBackend())
	require.NoError(t, err)
	require.NoError(t, st.FinishTurn(ctx, turn.ID, store.TurnSucceeded, nil, nil, ""))
	token, err := r.cond.MintTurnTokenAtForTest(dlg.SessionID, turn.ID, followUp, src)
	require.NoError(t, err)

	moved, err := r.cond.InjectDelegation(ctx, token, dlg.ID, "use main, not the release branch")
	require.NoError(t, err)
	assert.Equal(t, followUp, moved.TriggerRef)
	got, err := st.GetDelegation(ctx, dlg.ID)
	require.NoError(t, err)
	assert.Equal(t, followUp, got.TriggerRef, "recorded, so a restart relays to the follow-up too")

	release()
	waitFor(t, 30*time.Second, "the delegation to end", func() bool {
		return delegationStatus(st, dlg.ID) != store.TurnRunning
	})
	failures := posts(src.Records(), conductor.OutFailure)
	require.Len(t, failures, 1)
	assert.Equal(t, followUp, failures[0].Ref, "said under the follow-up, not the first question")
}

// TestInjectingFromTheSameMessageMovesNothing: a turn of the message the task already answers
// leaves it where it is.
func TestInjectingFromTheSameMessageMovesNothing(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	release := fake.HoldTasks()
	t.Cleanup(release)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	r, dlg, _ := resumedDelegation(t, st, fake, src, "55.1", true)
	ctx := context.Background()
	waitFor(t, 30*time.Second, "the delegation to be followed", func() bool { return r.cond.FollowingForTest(dlg.ID) })
	token, err := r.cond.MintTurnTokenAtForTest(dlg.SessionID, dlg.TurnID, dlg.TriggerRef, src)
	require.NoError(t, err)
	_, err = r.cond.InjectDelegation(ctx, token, dlg.ID, "and the docs")
	require.NoError(t, err)
	got, err := st.GetDelegation(ctx, dlg.ID)
	require.NoError(t, err)
	assert.Equal(t, dlg.TriggerRef, got.TriggerRef)
}

// TestADelegationStoppedByAMissingServerSaysWhatToDo is a playbook naming an MCP server the
// person cannot have. The task never starts, and the turn's delegate call answers with the
// person's words alone: the deployment's name, the server's, and the one thing to do.
func TestADelegationStoppedByAMissingServerSaysWhatToDo(t *testing.T) {
	st := newStore(t)
	fake := newFakePodium(t)
	src := fakesource.New(conductor.KindDev)
	t.Cleanup(src.Close)

	dir := t.TempDir()
	require.NoError(t, os.WriteFile(dir+"/profile.yaml", []byte(`name: podium
display_name: Podium
system_prompt: be Podium
model: claude-opus-5
`), 0o600))
	require.NoError(t, os.MkdirAll(dir+"/playbooks", 0o750))
	require.NoError(t, os.WriteFile(dir+"/playbooks/notes.yaml", []byte(`image: podium-agent-runtime:dev
system_prompt: write it down
allowed_tools: [read]
mcp_servers: [wiki]
`), 0o600))
	p, err := profiles.Load(dir)
	require.NoError(t, err)

	host := hostRuntime(t, "sk-test")
	r := startWith(t, st, fake, src, func(o *conductor.Options) {
		o.Host = host
		o.Profiles = profiles.NewLive(p)
	})
	host.TurnURL = turnAPI(t, r.cond).URL

	ev := inbound("C1/13.1", "write down what we decided")
	ev.Env = hostEnv(map[string]string{hostFakeDelegateEnv: "notes|write down what we decided"})
	require.NoError(t, src.Send(context.Background(), ev))
	waitFor(t, 60*time.Second, "the host turn to finish", func() bool {
		return turnStatus(st, ev.SourceKey) == store.TurnSucceeded
	})

	report := delegated(t, src.Records())
	assert.Equal(t, "failed_precondition", report.Code)
	assert.Equal(t, "wiki isn't set up in Podium yet. Ask an admin to add it.", report.Message,
		"the message is the person's, word for word, with nothing in front of it")
	assert.Empty(t, fake.Specs(), "the task never starts")
}
