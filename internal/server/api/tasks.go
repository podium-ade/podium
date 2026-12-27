// Package api holds the operator-facing Connect handlers: tasks and node administration.
// Identity comes from the transport middleware; nothing here authenticates anyone.
package api

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/server/secrets"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
	"github.com/podium-ade/podium/pkg/spec"
)

// Canceller is the node registry's cancel path.
type Canceller interface {
	Cancel(ctx context.Context, nodeID, taskID, reason string) error
}

// Injector is the node registry's path for a human message into a running task, and for
// ending a finished task's wait for one.
type Injector interface {
	Inject(ctx context.Context, nodeID, taskID, text string) error
	EndWait(ctx context.Context, nodeID, taskID string) error
}

// PreviewReleaser is the node registry's path for ending a finished task's preview.
type PreviewReleaser interface {
	ReleasePreview(ctx context.Context, nodeID, taskID, reason string) error
}

// DefaultMaxPreviewTTL caps how long a preview may ask to stay up, PODIUM_PREVIEW_MAX_TTL.
// A held preview keeps its node slot, so an unbounded one is a slot lost for good.
const DefaultMaxPreviewTTL = 24 * time.Hour

// Events is the logs service, as much of it as the API needs.
type Events interface {
	Subscribe(ctx context.Context, taskID string, fromSeq uint64) (<-chan *podiumv1.TaskEvent, error)
}

// SecretChecker answers whether the secrets a spec names exist, without reading their
// values. It is optional: a server with no master key has no secrets to check against and
// refuses the task at assignment instead.
type SecretChecker interface {
	CheckRefs(ctx context.Context, refs []spec.SecretRef) error
}

// TaskService implements podium.v1.TaskService.
type TaskService struct {
	store   *store.Store
	events  Events
	nodes   Canceller
	inject  Injector
	release PreviewReleaser
	secrets SecretChecker
	logger  *slog.Logger
	// maxPreviewTTL is the longest expose.ttl admission accepts.
	maxPreviewTTL time.Duration
	// desktops mints desktop links; nil when PODIUM_DESKTOP_URL is unset.
	desktops DesktopMinter
	// gate hides a restricted playbook's tasks from people its roles do not allow. Nil
	// hides nothing.
	gate *PlaybookGate
}

// SetPlaybookGate turns playbook restrictions on for the task API.
func (s *TaskService) SetPlaybookGate(g *PlaybookGate) { s.gate = g }

// DesktopMinter is internal/server/desktop.Service, as the task API needs it.
type DesktopMinter interface {
	Mint(taskID, port, login string) (string, time.Time, error)
	// Ready is whether the task's desktop answers yet.
	Ready(ctx context.Context, taskID string) bool
}

// SetDesktops turns CreateDesktopTicket on.
func (s *TaskService) SetDesktops(m DesktopMinter) { s.desktops = m }

// desktopPort and terminalPort are the exposed ports a desktop playbook names voxl's and ttyd's
// ports (desktop.PortName, desktop.TerminalPortName).
const (
	desktopPort  = "desktop"
	terminalPort = "terminal"
)

// NewTaskService returns the task API. injector may be the same object as canceller
// (the node registry implements both); nil means InjectTask is unavailable.
func NewTaskService(st *store.Store, events Events, canceller Canceller, checker SecretChecker, logger *slog.Logger) *TaskService {
	if logger == nil {
		logger = slog.Default()
	}
	s := &TaskService{
		store: st, events: events, nodes: canceller, secrets: checker, logger: logger,
		maxPreviewTTL: DefaultMaxPreviewTTL,
	}
	if inj, ok := canceller.(Injector); ok {
		s.inject = inj
	}
	if rel, ok := canceller.(PreviewReleaser); ok {
		s.release = rel
	}
	return s
}

// SetMaxPreviewTTL overrides DefaultMaxPreviewTTL. Zero or less keeps the default.
func (s *TaskService) SetMaxPreviewTTL(d time.Duration) {
	if d > 0 {
		s.maxPreviewTTL = d
	}
}

// CreateDesktopTicket is a link to a running task's desktop for the caller, and to its terminal
// when the task exposes one. It asks what
// GetTask asks — a member may see any task — plus that the task is running and is a desktop
// playbook's. The link is checked again on every request it makes, against the task as it
// is then.
func (s *TaskService) CreateDesktopTicket(
	ctx context.Context,
	req *connect.Request[podiumv1.CreateDesktopTicketRequest],
) (*connect.Response[podiumv1.CreateDesktopTicketResponse], error) {
	if s.desktops == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			errors.New("desktops are not configured on this server: set PODIUM_DESKTOP_URL"))
	}
	task, err := s.store.GetTask(ctx, req.Msg.GetTaskId())
	if err != nil {
		return nil, storeError(err)
	}
	if err := s.gate.MayRead(ctx, task); err != nil {
		return nil, storeError(err)
	}
	if err := desktopProblem(task); err != nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, err)
	}
	link, exp, err := s.desktops.Mint(task.ID, desktopPort, login(ctx))
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	res := &podiumv1.CreateDesktopTicketResponse{
		Url: link, ExpiresAt: timestamppb.New(exp), Ready: s.desktops.Ready(ctx, task.ID),
	}
	if task.Spec.Expose.Ports[terminalPort].Port != 0 {
		// The terminal's link is minted with the desktop's, so they expire together.
		if res.TerminalUrl, _, err = s.desktops.Mint(task.ID, terminalPort, login(ctx)); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
	}
	return connect.NewResponse(res), nil
}

// desktopProblem is why a task has no desktop to show, or nil.
func desktopProblem(task store.Task) error {
	if task.Spec.Expose == nil || task.Spec.Expose.Ports[desktopPort].Port == 0 {
		return fmt.Errorf("task %s has no desktop: its playbook is not a desktop playbook", task.ID)
	}
	if task.Status != store.StatusRunning {
		return fmt.Errorf("task %s is %s: a desktop is there only while its task runs", task.ID, task.Status)
	}
	return nil
}

// CreateTask validates the spec and queues the task. Scheduling is the scheduler's problem.
func (s *TaskService) CreateTask(
	ctx context.Context,
	req *connect.Request[podiumv1.CreateTaskRequest],
) (*connect.Response[podiumv1.CreateTaskResponse], error) {
	ts := spec.FromProto(req.Msg.GetSpec())
	if ts == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("create task: spec is required"))
	}
	ts.ApplyDefaults()
	if err := ts.Validate(); err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("invalid task spec: %w", err))
	}
	// Who may name a secret is settled before the row exists. A global name is the
	// conductor's to attach. A personal name is the owner's, or the conductor's when the
	// task is for that owner. A refusal is not a failed task: nothing was admitted.
	if err := authorizeSecretAttach(ctx, ts.Secrets); err != nil {
		return nil, connect.NewError(connect.CodePermissionDenied, err)
	}
	if x := ts.Expose; x != nil && x.TTL.Std() > s.maxPreviewTTL {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(
			"invalid task spec: expose.ttl %s is longer than this server allows (%s, PODIUM_PREVIEW_MAX_TTL)",
			x.TTL, s.maxPreviewTTL))
	}
	// Admission checks that the named secrets exist. The scheduler still resolves their
	// values at assignment — the value should be in server memory for as short a time as it
	// can be — but *existence* is settled here, because the only thing that used to notice
	// was a dispatch, and on a cluster with no node connected there is no dispatch. A task
	// that could never run then sat queued forever instead of saying why.
	//
	// A missing personal secret, and nothing else, fails before a task exists: the error
	// names the secret, and the conductor must not learn another login's names by listing.
	// A missing global secret still leaves the failed row, including when the same spec
	// also names a personal secret. ErrNoKey is not a missing name, so it leaves the row
	// too: that is the record that this server has no master key.
	var admission error
	if s.secrets != nil && len(ts.Secrets) > 0 {
		global, personal := splitSecretRefs(ts.Secrets)
		if len(global) > 0 {
			if err := s.secrets.CheckRefs(ctx, global); err != nil {
				admission = err
			}
		}
		if admission == nil && len(personal) > 0 {
			if err := s.secrets.CheckRefs(ctx, personal); err != nil {
				if errors.Is(err, secrets.ErrMissing) {
					return nil, connect.NewError(connect.CodeNotFound, err)
				}
				admission = err
			}
		}
	}

	task, err := s.store.CreateTask(ctx, store.NewTask{
		Spec:        *ts,
		Priority:    req.Msg.GetPriority(),
		RequestedBy: login(ctx),
		MaxAttempts: int32(ts.MaxAttempts),
		Playbook:    conductorPlaybook(ctx, req.Msg.GetPlaybook()),
	})
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	s.logger.InfoContext(ctx, "task created",
		"task_id", task.ID, "image", task.Spec.Image, "labels", task.Spec.Labels,
		"requested_by", task.RequestedBy, "priority", task.Priority)

	if admission != nil {
		// The task is created and then failed rather than refused outright: the row is
		// the record of what somebody tried to run and why it could not, and it is what
		// `podium run` follows to print the reason. No attempt is spent and no node is
		// ever told about it.
		task = s.failAdmission(ctx, task, admission)
	}
	return connect.NewResponse(&podiumv1.CreateTaskResponse{Task: taskToProto(task)}), nil
}

// conductorPlaybook is the playbook a task is filed under: the conductor's word, and nobody
// else's. A person naming one could otherwise hide their task from everybody its roles leave
// out.
func conductorPlaybook(ctx context.Context, playbook string) string {
	if id, ok := transport.From(ctx); ok && id.Kind == transport.KindAgent {
		return strings.TrimSpace(playbook)
	}
	return ""
}

// failAdmission moves a task straight to failed because something about it can never be
// satisfied, and returns whatever the row ended up as.
func (s *TaskService) failAdmission(ctx context.Context, task store.Task, cause error) store.Task {
	reason := cause.Error()
	now := time.Now().UTC()
	s.logger.WarnContext(ctx, "task cannot be satisfied and was failed at admission",
		"task_id", task.ID, "reason", reason)
	failed, err := s.store.TransitionTask(ctx, task.ID,
		[]store.Status{store.StatusQueued}, store.StatusFailed,
		store.Patch{FailureReason: &reason, FinishedAt: &now})
	if err != nil {
		s.logger.ErrorContext(ctx, "failing an unsatisfiable task failed", "task_id", task.ID, "error", err)
		return task
	}
	return failed
}

// GetTask returns one task.
func (s *TaskService) GetTask(
	ctx context.Context,
	req *connect.Request[podiumv1.GetTaskRequest],
) (*connect.Response[podiumv1.GetTaskResponse], error) {
	task, err := s.store.GetTask(ctx, req.Msg.GetTaskId())
	if err != nil {
		return nil, storeError(err)
	}
	if err := s.gate.MayRead(ctx, task); err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&podiumv1.GetTaskResponse{Task: s.withPreviews(ctx, taskToProto(task))[0]}), nil
}

// withPreviews fills in the preview of every task that has one. A store that cannot answer
// costs the previews and nothing else: the tasks themselves are still worth returning.
func (s *TaskService) withPreviews(ctx context.Context, tasks ...*podiumv1.Task) []*podiumv1.Task {
	ids := make([]string, 0, len(tasks))
	for _, t := range tasks {
		if t.GetSpec().GetExpose() != nil {
			ids = append(ids, t.GetId())
		}
	}
	if len(ids) == 0 {
		return tasks
	}
	previews, err := s.store.ListPreviews(ctx, ids)
	if err != nil {
		s.logger.WarnContext(ctx, "reading previews failed", "error", err)
		return tasks
	}
	for _, t := range tasks {
		if p, ok := previews[t.GetId()]; ok {
			t.Preview = previewToProto(p)
		}
	}
	return tasks
}

// ReleasePreview ends a finished task's preview before its ttl does. The row is released
// first and the node told second, so a node that is away tears it down when it reconnects.
func (s *TaskService) ReleasePreview(
	ctx context.Context,
	req *connect.Request[podiumv1.ReleasePreviewRequest],
) (*connect.Response[podiumv1.ReleasePreviewResponse], error) {
	taskID := req.Msg.GetTaskId()
	task, err := s.store.GetTask(ctx, taskID)
	if err != nil {
		return nil, storeError(err)
	}
	if err := s.gate.MayRead(ctx, task); err != nil {
		return nil, storeError(err)
	}
	reason := "released by " + login(ctx)
	p, released, err := s.store.ReleasePreview(ctx, taskID, reason)
	if err != nil {
		return nil, storeError(err)
	}
	if released {
		s.logger.InfoContext(ctx, "preview released", "task_id", taskID, "node_id", p.NodeID, "reason", reason)
		if p.NodeID != "" && s.release != nil {
			if err := s.release.ReleasePreview(ctx, p.NodeID, taskID, reason); err != nil {
				s.logger.WarnContext(ctx, "the node will hear about the release when it reconnects",
					"task_id", taskID, "node_id", p.NodeID, "error", err)
			}
		}
	}
	return connect.NewResponse(&podiumv1.ReleasePreviewResponse{Task: s.withPreviews(ctx, taskToProto(task))[0]}), nil
}

// ListTasks pages newest-first. next_cursor is empty on the last page; feed it back verbatim.
func (s *TaskService) ListTasks(
	ctx context.Context,
	req *connect.Request[podiumv1.ListTasksRequest],
) (*connect.Response[podiumv1.ListTasksResponse], error) {
	f := req.Msg.GetFilter()
	filter := store.Filter{
		NodeID:        f.GetNodeId(),
		RequestedBy:   f.GetRequestedBy(),
		Search:        strings.TrimSpace(f.GetSearch()),
		CreatedAfter:  timeFromProto(f.GetCreatedAfter()),
		CreatedBefore: timeFromProto(f.GetCreatedBefore()),
	}
	for _, st := range f.GetStatus() {
		if mapped, ok := taskStatusStore[st]; ok {
			filter.Status = append(filter.Status, mapped)
		}
	}
	page := store.Page{Limit: int(req.Msg.GetPage().GetLimit()), Cursor: req.Msg.GetPage().GetCursor()}
	hidden, err := s.gate.Hidden(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	filter.HiddenPlaybooks = hidden

	tasks, next, err := s.store.ListTasks(ctx, filter, page)
	if err != nil {
		return nil, storeError(err)
	}
	out := make([]*podiumv1.Task, 0, len(tasks))
	for _, t := range tasks {
		out = append(out, listedTask(t))
	}
	return connect.NewResponse(&podiumv1.ListTasksResponse{Tasks: s.withPreviews(ctx, out...), NextCursor: next}), nil
}

// listedTask is a task as ListTasks shows it: the spec without its environment and without
// the contents of its file mounts. An agent task carries its turn and its Agent Skills
// there, hundreds of KB each, and the web UI polls the list every few seconds. GetTask
// still answers with the whole spec.
func listedTask(t store.Task) *podiumv1.Task {
	out := taskToProto(t)
	spec := out.GetSpec()
	if spec == nil {
		return out
	}
	spec.Env = nil
	for _, m := range spec.GetMounts() {
		m.Files = nil
	}
	return out
}

// CancelTask cancels a queued task outright and asks the node to stop anything further along.
// It never waits for the container to die: with the task command as PID 1 a default-disposition
// SIGTERM is discarded, so a cancel routinely costs the node's full 30s grace period. The
// terminal status lands when the exited/finished events arrive.
func (s *TaskService) CancelTask(
	ctx context.Context,
	req *connect.Request[podiumv1.CancelTaskRequest],
) (*connect.Response[podiumv1.CancelTaskResponse], error) {
	taskID := req.Msg.GetTaskId()
	reason := req.Msg.GetReason()
	if reason == "" {
		reason = "cancelled by " + login(ctx)
	}
	task, err := s.store.GetTask(ctx, taskID)
	if err != nil {
		return nil, storeError(err)
	}
	if err := s.gate.MayRead(ctx, task); err != nil {
		return nil, storeError(err)
	}

	switch {
	case task.Status.Terminal():
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			fmt.Errorf("cancel task %s: it is already %s", taskID, task.Status))
	case task.Status == store.StatusQueued:
		now := time.Now().UTC()
		cancelled, err := s.store.TransitionTask(ctx, taskID,
			[]store.Status{store.StatusQueued}, store.StatusCancelled,
			store.Patch{FinishedAt: &now, FailureReason: &reason})
		if err != nil {
			return nil, storeError(err)
		}
		s.logger.InfoContext(ctx, "queued task cancelled", "task_id", taskID, "reason", reason)
		return connect.NewResponse(&podiumv1.CancelTaskResponse{Task: taskToProto(cancelled)}), nil
	}

	// The intent is written to the row, not to a map in this process: a server restart
	// between here and the node's finished event used to lose it and land the task
	// succeeded. TransitionTask reads it back under the row lock.
	task, err = s.store.RequestCancel(ctx, taskID, reason, store.StatusCancelled)
	if err != nil {
		return nil, storeError(err)
	}
	if task.NodeID == "" {
		s.logger.WarnContext(ctx, "cancelling a task with no node", "task_id", taskID, "status", task.Status)
	} else if err := s.nodes.Cancel(ctx, task.NodeID, taskID, reason); err != nil {
		// The node is unreachable. The scheduler's sweep re-sends the cancel while the
		// node is back, and gives up on it after the cancel grace.
		s.logger.WarnContext(ctx, "cancel could not reach the node",
			"task_id", taskID, "node_id", task.NodeID, "error", err)
	}
	s.logger.InfoContext(ctx, "task cancel requested", "task_id", taskID, "status", task.Status, "reason", reason)
	return connect.NewResponse(&podiumv1.CancelTaskResponse{Task: taskToProto(task)}), nil
}

// InjectTask delivers one human message into a running task. The container stays up.
// With end_wait it instead tells a task that has answered to stop waiting for a follow-up.
func (s *TaskService) InjectTask(
	ctx context.Context,
	req *connect.Request[podiumv1.InjectTaskRequest],
) (*connect.Response[podiumv1.InjectTaskResponse], error) {
	taskID := req.Msg.GetTaskId()
	text := strings.TrimSpace(req.Msg.GetText())
	endWait := req.Msg.GetEndWait()
	if taskID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("inject task: task_id is required"))
	}
	if endWait && text != "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("inject task: end_wait carries no text"))
	}
	if text == "" && !endWait {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("inject task: text is required"))
	}
	if s.inject == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("inject task: this server cannot reach a node"))
	}
	task, err := s.store.GetTask(ctx, taskID)
	if err != nil {
		return nil, storeError(err)
	}
	if err := s.gate.MayRead(ctx, task); err != nil {
		return nil, storeError(err)
	}
	if task.Status.Terminal() {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			fmt.Errorf("inject task %s: it is already %s", taskID, task.Status))
	}
	if task.Status != store.StatusRunning {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			fmt.Errorf("inject task %s: it is %s, not running", taskID, task.Status))
	}
	if task.NodeID == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			fmt.Errorf("inject task %s: it has no node", taskID))
	}
	if endWait {
		if err := s.inject.EndWait(ctx, task.NodeID, taskID); err != nil {
			return nil, connect.NewError(connect.CodeUnavailable, err)
		}
		s.logger.InfoContext(ctx, "task end of wait requested", "task_id", taskID, "node_id", task.NodeID)
		return connect.NewResponse(&podiumv1.InjectTaskResponse{}), nil
	}
	if err := s.inject.Inject(ctx, task.NodeID, taskID, text); err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	s.logger.InfoContext(ctx, "task inject requested", "task_id", taskID, "node_id", task.NodeID)
	return connect.NewResponse(&podiumv1.InjectTaskResponse{}), nil
}

// StreamTaskEvents replays everything stored after from_seq and then follows the task live. The
// two storage tables share the node's single per-task seq space, so the merged stream is in
// strict seq order. It ends when the task is terminal and every event has been sent.
func (s *TaskService) StreamTaskEvents(
	ctx context.Context,
	req *connect.Request[podiumv1.StreamTaskEventsRequest],
	stream *connect.ServerStream[podiumv1.TaskEvent],
) error {
	if err := s.gate.MayReadTaskID(ctx, req.Msg.GetTaskId()); err != nil {
		return storeError(err)
	}
	events, err := s.events.Subscribe(ctx, req.Msg.GetTaskId(), req.Msg.GetFromSeq())
	if err != nil {
		return storeError(err)
	}
	for e := range events {
		if err := stream.Send(e); err != nil {
			return err
		}
	}
	return ctx.Err()
}

// authorizeSecretAttach is who may put a secret on a task. An empty owner is global, and
// only the conductor attaches one. A set owner is that person's secret: the person, or the
// conductor naming them. The error for a global name names the conductor, so a caller can
// tell a permission failure from a missing secret.
func authorizeSecretAttach(ctx context.Context, refs []spec.SecretRef) error {
	if len(refs) == 0 {
		return nil
	}
	id, ok := transport.From(ctx)
	if !ok {
		return errors.New("the conductor attaches that secret")
	}
	for _, ref := range refs {
		if ref.Owner == "" {
			if id.Kind != transport.KindAgent {
				return fmt.Errorf("the conductor attaches that secret %q", ref.Name)
			}
			continue
		}
		switch id.Kind {
		case transport.KindAgent:
		case transport.KindUser:
			if id.Login != ref.Owner {
				return fmt.Errorf("secret %q belongs to another person", ref.Name)
			}
		default:
			return fmt.Errorf("secret %q is personal and this caller cannot attach it", ref.Name)
		}
	}
	return nil
}

// splitSecretRefs separates company secrets from a person's. An empty owner is global.
func splitSecretRefs(refs []spec.SecretRef) (global, personal []spec.SecretRef) {
	for _, ref := range refs {
		if ref.Owner == "" {
			global = append(global, ref)
		} else {
			personal = append(personal, ref)
		}
	}
	return global, personal
}

// login is the identity the transport middleware attached, or "unknown" when a handler was
// reached without it.
func login(ctx context.Context) string {
	if id, ok := transport.From(ctx); ok && id.Login != "" {
		return id.Login
	}
	return "unknown"
}

// storeError maps the store's sentinels onto Connect codes.
func storeError(err error) error {
	switch {
	case errors.Is(err, store.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, err)
	case errors.Is(err, store.ErrInvalidTransition):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, store.ErrInvalidRole):
		return connect.NewError(connect.CodeInvalidArgument, err)
	case errors.Is(err, store.ErrLastOwner):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, store.ErrInvalidArgument):
		return connect.NewError(connect.CodeInvalidArgument, err)
	case errors.Is(err, store.ErrRoleNameTaken), errors.Is(err, store.ErrServiceAccountNameTaken):
		return connect.NewError(connect.CodeAlreadyExists, err)
	default:
		return connect.NewError(connect.CodeInternal, err)
	}
}
