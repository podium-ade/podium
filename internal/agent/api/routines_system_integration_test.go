//go:build integration

package api

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/store"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
	"github.com/podium-ade/podium/internal/proto/podium/agent/v1/agentv1connect"
)

// adminClient is a signed-in admin or owner: the proxy marks the request infra.
func (f chatFixture) adminClient(login string) agentv1connect.AgentServiceClient {
	return agentv1connect.NewAgentServiceClient(http.DefaultClient, f.url,
		connect.WithInterceptors(connect.UnaryInterceptorFunc(func(next connect.UnaryFunc) connect.UnaryFunc {
			return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
				req.Header().Set("Authorization", "Bearer "+chatToken)
				req.Header().Set(LoginHeader, login)
				req.Header().Set(InfraHeader, "1")
				return next(ctx, req)
			}
		})))
}

func ciFixerDraft() *agentv1.RoutineDraft {
	return &agentv1.RoutineDraft{
		Name: "Fix failing CI", Schedule: "*/5 * * * *", Timezone: "UTC",
		Instruction: "Look for failed checks on open pull requests in the API repo and report what you would change.",
		DailyCapUsd: 5,
	}
}

// A system routine is an admin's to set up, runs as nobody, and is seen by admins alone.
func TestASystemRoutineIsSetUpAndSeenByAdminsAlone(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)

	_, err := f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: ciFixerDraft(), Scope: store.RoutineScopeSystem,
	}))
	assert.Equal(t, "permission_denied", codeOf(err))

	created, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: ciFixerDraft(), Scope: store.RoutineScopeSystem,
	}))
	require.NoError(t, err)
	r := created.Msg.GetRoutine()
	assert.Equal(t, store.RoutineScopeSystem, r.GetScope())
	assert.Empty(t, r.GetOwnerLogin(), "a system routine is nobody's")
	assert.Equal(t, "alice", r.GetCreatedBy())
	assert.Empty(t, r.GetRepos(), "the instruction names its repositories; nobody lists them")
	assert.InDelta(t, 5.0, r.GetDailyCapUsd(), 0.001)

	// Every five minutes is under a person's floor, and fine for a system routine.
	_, err = f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: &agentv1.RoutineDraft{Name: "x", Schedule: "*/5 * * * *", Instruction: "y"},
	}))
	assert.Equal(t, "invalid_argument", codeOf(err))

	// Another admin sees it beside their own; a member does not.
	listed, err := f.adminClient("carol").ListRoutines(ctx, connect.NewRequest(&agentv1.ListRoutinesRequest{}))
	require.NoError(t, err)
	require.Len(t, listed.Msg.GetRoutines(), 1)
	assert.Equal(t, r.GetId(), listed.Msg.GetRoutines()[0].GetId())
	listed, err = f.clientAs("bob").ListRoutines(ctx, connect.NewRequest(&agentv1.ListRoutinesRequest{}))
	require.NoError(t, err)
	assert.Empty(t, listed.Msg.GetRoutines())
	_, err = f.clientAs("bob").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{Id: r.GetId()}))
	assert.Equal(t, "not_found", codeOf(err))

	// Its chat: admins read it, nobody writes in it, and a member cannot open it.
	chat, err := f.store.GetChat(ctx, r.GetChatId())
	require.NoError(t, err)
	assert.Empty(t, chat.Login)
	role, err := f.svc.chatRole(adminCtx("carol"), chat, "carol")
	require.NoError(t, err)
	assert.Equal(t, store.RoleViewer, role)
	assert.False(t, store.MayWrite(role))
	// Not even the dev token writes in it.
	role, err = f.svc.chatRole(context.WithValue(loginCtx("local"), scopeKey{}, ScopeAll), chat, "local")
	require.NoError(t, err)
	assert.Equal(t, store.RoleViewer, role)
	role, err = f.svc.chatRole(loginCtx("bob"), chat, "bob")
	require.NoError(t, err)
	assert.Empty(t, role)
	// Opening it does not make the admin a member of it.
	role, err = f.svc.openChat(adminCtx("carol"), chat, "carol", "")
	require.NoError(t, err)
	assert.Equal(t, store.RoleViewer, role)
	joined, err := f.store.ChatVisibleTo(ctx, chat.ID, "carol")
	require.NoError(t, err)
	assert.False(t, joined)

	// A system routine cannot speak with a person's assistant.
	d := ciFixerDraft()
	d.PersonalityId = "pers_x"
	_, err = f.adminClient("carol").UpdateRoutine(ctx, connect.NewRequest(&agentv1.UpdateRoutineRequest{Id: r.GetId(), Draft: d}))
	assert.Equal(t, "invalid_argument", codeOf(err))

	// Admins edit it; the change is in its history and the audit log.
	d = ciFixerDraft()
	d.Instruction = "Fix failed checks on open pull requests: one fix per failing commit."
	_, err = f.adminClient("carol").UpdateRoutine(ctx, connect.NewRequest(&agentv1.UpdateRoutineRequest{Id: r.GetId(), Draft: d}))
	require.NoError(t, err)
	revs, err := f.adminClient("alice").ListRoutineRevisions(ctx, connect.NewRequest(&agentv1.ListRoutineRevisionsRequest{Id: r.GetId()}))
	require.NoError(t, err)
	require.Len(t, revs.Msg.GetRevisions(), 2)
	assert.Equal(t, "carol", revs.Msg.GetRevisions()[0].GetChangedBy())
	assert.Contains(t, revs.Msg.GetRevisions()[0].GetInstruction(), "one fix per failing commit")
	assert.Equal(t, "alice", revs.Msg.GetRevisions()[1].GetChangedBy())

	seen := strings.Join(f.audit.seen(), "\n")
	assert.Contains(t, seen, "alice routine.create "+r.GetId())
	assert.Contains(t, seen, "carol routine.update "+r.GetId())
}

// Repositories are named in the instruction, so a draft's list is ignored, not stored.
func TestARoutineDraftsRepositoriesAreIgnored(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)
	d := digestDraft()
	d.Repos = []string{"acme/api"}
	created, err := f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: d}))
	require.NoError(t, err)
	assert.Empty(t, created.Msg.GetRoutine().GetRepos())
}

// An admin sees everybody's routines as metadata, may pause one, and the owner is told.
func TestAnAdminSeesPersonalRoutinesAsMetadataAndMayPauseOne(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)
	created, err := f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: digestDraft()}))
	require.NoError(t, err)
	r := created.Msg.GetRoutine()

	_, err = f.clientAs("dana").ListMemberRoutines(ctx, connect.NewRequest(&agentv1.ListMemberRoutinesRequest{}))
	assert.Equal(t, "permission_denied", codeOf(err))

	list, err := f.adminClient("alice").ListMemberRoutines(ctx, connect.NewRequest(&agentv1.ListMemberRoutinesRequest{}))
	require.NoError(t, err)
	require.Len(t, list.Msg.GetRoutines(), 1)
	m := list.Msg.GetRoutines()[0]
	assert.Equal(t, "bob", m.GetOwnerLogin())
	assert.Equal(t, "weekdays at 09:00", m.GetScheduleText())

	// The admin still cannot read it or its chat.
	_, err = f.adminClient("alice").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{Id: r.GetId()}))
	assert.Equal(t, "not_found", codeOf(err))
	chat, err := f.store.GetChat(ctx, r.GetChatId())
	require.NoError(t, err)
	role, err := f.svc.chatRole(adminCtx("alice"), chat, "alice")
	require.NoError(t, err)
	assert.Empty(t, role, "an admin never reads a person's routine chat")

	paused, err := f.adminClient("alice").PauseRoutine(ctx, connect.NewRequest(&agentv1.PauseRoutineRequest{Id: r.GetId()}))
	require.NoError(t, err)
	assert.False(t, paused.Msg.GetRoutine().GetEnabled())
	assert.Empty(t, paused.Msg.GetRoutine().GetInstruction(), "an admin gets metadata back, not the routine")
	assert.Equal(t, "Paused by an admin.", paused.Msg.GetRoutine().GetPausedReason())

	inbox, err := f.clientAs("bob").ListNotifications(ctx, connect.NewRequest(&agentv1.ListNotificationsRequest{}))
	require.NoError(t, err)
	require.Len(t, inbox.Msg.GetNotifications(), 1)
	n := inbox.Msg.GetNotifications()[0]
	assert.Equal(t, "routine", n.GetKind())
	assert.Equal(t, "alice", n.GetActor())
	assert.Equal(t, "Paused by an admin.", n.GetDetail())

	// The owner resumes it.
	_, err = f.clientAs("bob").ResumeRoutine(ctx, connect.NewRequest(&agentv1.ResumeRoutineRequest{Id: r.GetId()}))
	require.NoError(t, err)
}

// The per-person limits: admins set them, and a person's count follows them.
func TestAdminsSetHowManyRoutinesAPersonMayHave(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)

	got, err := f.clientAs("bob").GetRoutineLimits(ctx, connect.NewRequest(&agentv1.GetRoutineLimitsRequest{}))
	require.NoError(t, err)
	assert.Equal(t, int32(10), got.Msg.GetLimits().GetMaxPerPerson())

	_, err = f.clientAs("bob").SetRoutineLimits(ctx, connect.NewRequest(&agentv1.SetRoutineLimitsRequest{
		Limits: &agentv1.RoutineLimits{MaxPerPerson: 1},
	}))
	assert.Equal(t, "permission_denied", codeOf(err))
	_, err = f.adminClient("alice").SetRoutineLimits(ctx, connect.NewRequest(&agentv1.SetRoutineLimitsRequest{
		Limits: &agentv1.RoutineLimits{MaxPerPerson: 0},
	}))
	assert.Equal(t, "invalid_argument", codeOf(err))
	_, err = f.adminClient("alice").SetRoutineLimits(ctx, connect.NewRequest(&agentv1.SetRoutineLimitsRequest{
		Limits: &agentv1.RoutineLimits{MaxPerPerson: 1, PersonDailyCapUsd: 3},
	}))
	require.NoError(t, err)

	_, err = f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: digestDraft()}))
	require.NoError(t, err)
	_, err = f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: digestDraft()}))
	assert.Equal(t, "resource_exhausted", codeOf(err))
	assert.Contains(t, strings.Join(f.audit.seen(), "\n"), "alice routine.limits routines")
}

func triageDraft() *agentv1.RoutineDraft {
	return &agentv1.RoutineDraft{
		Name: "Triage new issues", Timezone: "UTC", Trigger: store.RoutineKindLinear,
		Events: []string{"Issue.create", "Comment.create"}, Teams: []string{"eng"},
		Instruction: "Label each new issue by its area, and say which you could not place.",
	}
}

// A routine on Linear events is an admin's to set, in either scope: the events carry issues
// from every team the app can see. It has no schedule and no next run.
func TestARoutineOnLinearEventsIsAnAdminsToSet(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)

	for _, scope := range []string{store.RoutineScopePersonal, store.RoutineScopeSystem} {
		_, err := f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
			Draft: triageDraft(), Scope: scope,
		}))
		assert.Equal(t, "permission_denied", codeOf(err), scope)
	}

	created, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: triageDraft(),
	}))
	require.NoError(t, err)
	r := created.Msg.GetRoutine()
	assert.Equal(t, store.RoutineKindLinear, r.GetTrigger())
	assert.Equal(t, []string{"Issue.create", "Comment.create"}, r.GetEvents())
	assert.Equal(t, []string{"ENG"}, r.GetTeams())
	assert.Empty(t, r.GetSchedule())
	assert.Equal(t, "On Linear: issue created, comment created (ENG)", r.GetScheduleText())
	assert.Nil(t, r.GetNextRunAt(), "a routine on Linear events has no next run to name")
	assert.Zero(t, r.GetPendingEvents())

	// Both is neither: a schedule beside the events is refused.
	both := triageDraft()
	both.Schedule = "0 9 * * *"
	_, err = f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: both}))
	assert.Equal(t, "invalid_argument", codeOf(err))
	none := triageDraft()
	none.Events = nil
	_, err = f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: none}))
	assert.Equal(t, "invalid_argument", codeOf(err))

	// A member's own scheduled routine cannot be moved onto Linear events.
	mine, err := f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: &agentv1.RoutineDraft{Name: "Digest", Schedule: "0 9 * * *", Instruction: "Summarise."},
	}))
	require.NoError(t, err)
	_, err = f.clientAs("bob").UpdateRoutine(ctx, connect.NewRequest(&agentv1.UpdateRoutineRequest{
		Id: mine.Msg.GetRoutine().GetId(), Draft: triageDraft(),
	}))
	assert.Equal(t, "permission_denied", codeOf(err))

	// Paused and resumed, it has no schedule to read.
	_, err = f.adminClient("alice").PauseRoutine(ctx, connect.NewRequest(&agentv1.PauseRoutineRequest{Id: r.GetId()}))
	require.NoError(t, err)
	resumed, err := f.adminClient("alice").ResumeRoutine(ctx, connect.NewRequest(&agentv1.ResumeRoutineRequest{Id: r.GetId()}))
	require.NoError(t, err)
	assert.True(t, resumed.Msg.GetRoutine().GetEnabled())

	// Events waiting for it are counted on it.
	n, err := f.store.StoreRoutineEvents(ctx, store.LinearDelivery{
		DeliveryID: "delivery-1", Event: "Issue.create", TeamKey: "ENG",
		Payload: []byte(`{"type":"Issue","action":"create","data":{"identifier":"ENG-1"}}`),
	})
	require.NoError(t, err)
	assert.Equal(t, 1, n)
	got, err := f.adminClient("alice").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{Id: r.GetId()}))
	require.NoError(t, err)
	assert.Equal(t, int32(1), got.Msg.GetRoutine().GetPendingEvents())
}

func ciDraft() *agentv1.RoutineDraft {
	return &agentv1.RoutineDraft{
		Name: "Fix failing CI", Timezone: "UTC", Trigger: store.RoutineKindGitHub,
		Events: []string{"workflow_run.failed"}, Teams: []string{"Acme/API"},
		Instruction: "Look at why each failed run failed, and propose the fix on its pull request.",
	}
}

// A routine on GitHub events is an admin's to set, as one on Linear events is: the events carry
// every repository the App is installed on. It has no schedule, no next run and no Run now, and
// its runs are in its own chat.
func TestARoutineOnGitHubEventsIsAnAdminsToSet(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)

	for _, scope := range []string{store.RoutineScopePersonal, store.RoutineScopeSystem} {
		_, err := f.clientAs("bob").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
			Draft: ciDraft(), Scope: scope,
		}))
		assert.Equal(t, "permission_denied", codeOf(err), scope)
	}

	created, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: ciDraft(), Scope: store.RoutineScopeSystem,
	}))
	require.NoError(t, err)
	r := created.Msg.GetRoutine()
	assert.Equal(t, store.RoutineKindGitHub, r.GetTrigger())
	assert.Equal(t, []string{"workflow_run.failed"}, r.GetEvents())
	assert.Equal(t, []string{"acme/api"}, r.GetTeams())
	assert.Equal(t, "On GitHub: workflow run failed (acme/api)", r.GetScheduleText())
	assert.Nil(t, r.GetNextRunAt())
	assert.Empty(t, r.GetChatId(), "its chat is opened by its first run")

	perPR := ciDraft()
	perPR.ChatMode = store.RoutineChatModeSubject
	inPRs, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: perPR}))
	require.NoError(t, err, "it may run in each pull request's conversation")
	assert.Equal(t, store.RoutineChatModeSubject, inPRs.Msg.GetRoutine().GetChatMode())
	assert.Equal(t, "On GitHub: workflow run failed (acme/api)", inPRs.Msg.GetRoutine().GetScheduleText())

	_, err = f.adminClient("alice").RunRoutineNow(ctx, connect.NewRequest(&agentv1.RunRoutineNowRequest{Id: r.GetId()}))
	assert.Error(t, err, "it runs when its events arrive")

	n, err := f.store.StoreGitHubRoutineEvents(ctx, store.GitHubDelivery{
		DeliveryID: "gh-1", Events: []string{"workflow_run.failed", "workflow_run.completed"}, Repo: "acme/api",
		Payload: []byte(`{"source":"github","type":"workflow_run","action":"completed","data":{"repo":"acme/api"}}`),
	})
	require.NoError(t, err)
	assert.Equal(t, 2, n, "both routines on failures in acme/api")
	got, err := f.adminClient("alice").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{Id: r.GetId()}))
	require.NoError(t, err)
	assert.Equal(t, int32(1), got.Msg.GetRoutine().GetPendingEvents())
}

// An admin reads a pull request's conversation once a routine has run in it — where a system
// routine's runs are — and only reads it; one no routine ran in is no admin's to read.
func TestAnAdminReadsAPullRequestsConversationARoutineRanIn(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)

	created, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: func() *agentv1.RoutineDraft { d := ciDraft(); d.ChatMode = store.RoutineChatModeSubject; return d }(),
		Scope: store.RoutineScopeSystem,
	}))
	require.NoError(t, err)
	conv, _, err := f.store.EnsureConversation(ctx, store.GitHubPullKey("acme/api", 42), "#42: Fix login")
	require.NoError(t, err)

	role, err := f.svc.chatRole(adminCtx("alice"), conv, "alice")
	require.NoError(t, err)
	assert.Empty(t, role, "no routine has run in it")

	run, ok, err := f.store.ClaimRoutineRun(ctx, created.Msg.GetRoutine().GetId(), time.Now(),
		store.RoutineTriggerEvent, store.RoutineRunRunning)
	require.NoError(t, err)
	require.True(t, ok)
	require.NoError(t, f.store.SetRoutineRunChat(ctx, run.ID, conv.ID))

	role, err = f.svc.chatRole(adminCtx("alice"), conv, "alice")
	require.NoError(t, err)
	assert.Equal(t, store.RoleViewer, role, "an admin reads the system routine's runs where they are")
	role, err = f.svc.chatRole(ctx, conv, "bob")
	require.NoError(t, err)
	assert.Empty(t, role, "a member does not")
	opened, err := f.svc.openChat(adminCtx("alice"), conv, "alice", "")
	require.NoError(t, err)
	assert.Equal(t, store.RoleViewer, opened)
	grants, err := f.store.ListChatAccess(ctx, conv.ID)
	require.NoError(t, err)
	assert.Empty(t, grants, "reading it as an admin joins nobody to it")
}

// A run that starts a playbook right away reports no line of its own: its list row says what the
// task answered and which pull request it was about, and the routine says when it last ran.
func TestARunsRowSaysWhatItsTaskAnswered(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)
	created, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{
		Draft: func() *agentv1.RoutineDraft { d := ciDraft(); d.ChatMode = store.RoutineChatModeSubject; return d }(),
		Scope: store.RoutineScopeSystem,
	}))
	require.NoError(t, err)
	id := created.Msg.GetRoutine().GetId()
	assert.Nil(t, created.Msg.GetRoutine().GetLastRunAt(), "it has not run")

	conv, _, err := f.store.EnsureConversation(ctx, store.GitHubPullKey("acme/api", 42), "#42: Fix login")
	require.NoError(t, err)
	run, ok, err := f.store.ClaimRoutineRun(ctx, id, time.Now(), store.RoutineTriggerEvent, store.RoutineRunRunning)
	require.NoError(t, err)
	require.True(t, ok)
	require.NoError(t, f.store.SetRoutineRunChat(ctx, run.ID, conv.ID))
	sess, err := f.store.UpsertSession(ctx, store.Session{SourceKind: "github", SourceKey: store.GitHubPullKey("acme/api", 42), Profile: "podium"})
	require.NoError(t, err)
	turn, err := f.store.CreateTurnFor(ctx, sess.ID, conv.ID, "", store.Backend{})
	require.NoError(t, err)
	require.NoError(t, f.store.LinkRoutineRunTurn(ctx, run.ID, turn.ID))
	dlg, err := f.store.CreateDelegation(ctx, store.NewDelegation{
		SessionID: sess.ID, TurnID: turn.ID, TriggerRef: conv.ID, Playbook: "review", Instruction: "Review it.",
	})
	require.NoError(t, err)
	require.NoError(t, f.store.FinishDelegation(ctx, dlg.ID, store.TurnSucceeded,
		"**Approve**: ok to merge. Review: https://github.com/acme/api/pull/42#r1\n\nMore.", nil, nil))
	_, ok, err = f.store.SettleRoutineRun(ctx, run.ID, store.RoutineRunDone, "", nil)
	require.NoError(t, err)
	require.True(t, ok)

	runs, err := f.adminClient("alice").ListRoutineRuns(ctx, connect.NewRequest(&agentv1.ListRoutineRunsRequest{Id: id}))
	require.NoError(t, err)
	require.Len(t, runs.Msg.GetRuns(), 1)
	assert.Equal(t, "Approve: ok to merge.", runs.Msg.GetRuns()[0].GetSummary())
	assert.Equal(t, "#42: Fix login", runs.Msg.GetRuns()[0].GetChatTitle())
	got, err := f.adminClient("alice").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{Id: id}))
	require.NoError(t, err)
	assert.Equal(t, store.RoutineRunDone, got.Msg.GetRoutine().GetLastRunStatus())
	assert.NotNil(t, got.Msg.GetRoutine().GetLastRunAt())
}

// A routine on Linear events may run in each ticket's conversation, and then has no chat of its
// own: the ticket's conversation is the issue's, never the routine's.
func TestARoutineMayRunInEachTicketsConversation(t *testing.T) {
	ctx := context.Background()
	f := newSharingFixture(t)

	sched := &agentv1.RoutineDraft{Name: "Digest", Schedule: "0 9 * * *", Instruction: "Summarise.", ChatMode: "subject"}
	_, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: sched}))
	assert.Equal(t, "invalid_argument", codeOf(err), "a routine on a schedule always runs in its own chat")

	d := triageDraft()
	d.ChatMode = store.RoutineChatModeSubject
	created, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: d}))
	require.NoError(t, err)
	r := created.Msg.GetRoutine()
	assert.Equal(t, store.RoutineChatModeSubject, r.GetChatMode())
	plain, err := f.adminClient("alice").CreateRoutine(ctx, connect.NewRequest(&agentv1.CreateRoutineRequest{Draft: triageDraft()}))
	require.NoError(t, err)
	assert.Equal(t, store.RoutineChatModeRoutine, plain.Msg.GetRoutine().GetChatMode(), "its own chat unless asked")

	assert.Empty(t, r.GetChatId(), "a routine that runs in each ticket's conversation has no chat of its own")

	conv, _, err := f.store.EnsureLinearConversation(ctx, store.LinearIssueKey("iss-12"), "ENG-12 Fix login")
	require.NoError(t, err)
	_, err = f.clientAs("alice").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{ChatId: conv.ID}))
	assert.Equal(t, "not_found", codeOf(err), "an issue's conversation is no routine's, whatever ran in it")

	// Switched back, its later runs are in its own chat, opened on its first run.
	back := triageDraft()
	updated, err := f.adminClient("alice").UpdateRoutine(ctx, connect.NewRequest(&agentv1.UpdateRoutineRequest{
		Id: r.GetId(), Draft: back,
	}))
	require.NoError(t, err)
	assert.Equal(t, store.RoutineChatModeRoutine, updated.Msg.GetRoutine().GetChatMode())
}

// A routine that runs several at once shows as running while any of its runs is, and Stop run
// stops every one of them, not only the newest while the rest keep spending.
func TestStopRunStopsEveryRunOfARoutineThatRunsSeveralAtOnce(t *testing.T) {
	ctx := context.Background()
	canceller := &fakeCanceller{}
	f := newChatFixtureWith(t, AgentServiceOptions{Canceller: canceller})
	r, err := f.store.CreateSystemRoutine(ctx, "alice", store.RoutineDraft{
		Name: "Fix merge conflicts", Timezone: "UTC", Instruction: "Merge the base in.",
		Kind: store.RoutineKindGitHub, Events: []string{store.GitHubConflictEvent},
		ChatMode: store.RoutineChatModeSubject, Playbook: "conflict-fixer", ParallelRuns: 3,
	})
	require.NoError(t, err)

	var chats []string
	for i, n := range []int{41, 42} {
		conv, _, err := f.store.EnsureConversation(ctx, store.GitHubPullKey("acme/api", n), "#"+strconv.Itoa(n))
		require.NoError(t, err)
		run, ok, err := f.store.ClaimRoutineRun(ctx, r.ID, time.Now().Add(time.Duration(i)*time.Microsecond),
			store.RoutineTriggerEvent, store.RoutineRunRunning)
		require.NoError(t, err)
		require.True(t, ok)
		require.NoError(t, f.store.SetRoutineRunChat(ctx, run.ID, conv.ID))
		sess, err := f.store.GetSessionByKey(ctx, conv.SourceKey)
		require.NoError(t, err)
		turn, err := f.store.CreateTurn(ctx, sess.ID, conv.ID, store.Backend{})
		require.NoError(t, err)
		require.NoError(t, f.store.LinkRoutineRunTurn(ctx, run.ID, turn.ID))
		chats = append(chats, conv.ID)
	}

	got, err := f.adminClient("alice").GetRoutine(ctx, connect.NewRequest(&agentv1.GetRoutineRequest{Id: r.ID}))
	require.NoError(t, err)
	assert.True(t, got.Msg.GetRoutine().GetRunning())

	_, err = f.adminClient("alice").CancelRoutineRun(ctx, connect.NewRequest(&agentv1.CancelRoutineRunRequest{Id: r.ID}))
	require.NoError(t, err)
	canceller.mu.Lock()
	defer canceller.mu.Unlock()
	assert.ElementsMatch(t, chats, canceller.calls, "both runs' turns, each in its pull request's chat")
}
