package store

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/podium-ade/podium/pkg/spec"
)

// Sentinel errors every caller is expected to match with errors.Is.
var (
	// ErrNotFound is returned when the addressed row does not exist.
	ErrNotFound = errors.New("store: not found")
	// ErrInvalidTransition is returned when a task is not in one of the requested `from`
	// states, when the edge is not in the legal state graph, or when a requeue would exceed
	// max_attempts.
	ErrInvalidTransition = errors.New("store: invalid task transition")
	// ErrTokenExpired is returned by ConsumeEnrollmentToken for a token past its expiry.
	ErrTokenExpired = errors.New("store: enrollment token expired")
	// ErrTokenUsed is returned by ConsumeEnrollmentToken for an already-consumed token.
	ErrTokenUsed = errors.New("store: enrollment token already used")
	// ErrAlreadyClaimed is returned by ClaimInstance when this control plane already has
	// an owner, and the caller is not that owner re-confirming the same domain.
	ErrAlreadyClaimed = errors.New("store: instance already claimed")
	// ErrDomainMismatch is returned by ClaimInstance when the typed domain is not the
	// caller's, and by a Google sign-in whose Workspace is not the claimed one.
	ErrDomainMismatch = errors.New("store: hosted domain does not match")
	// ErrInvalidRole is returned by AssignRole for a string that is not owner, admin
	// or member.
	ErrInvalidRole = errors.New("store: invalid role")
	// ErrLastOwner is returned by AssignRole when demoting the only remaining owner.
	// An instance with no owner cannot recover from the UI.
	ErrLastOwner = errors.New("store: cannot demote the last owner")
	// ErrInvalidArgument is returned for a value a caller sent that cannot be saved as it
	// is, such as an organization name over its cap.
	ErrInvalidArgument = errors.New("store: invalid argument")
)

// Status mirrors the tasks.status column.
type Status string

// The canonical task statuses.
const (
	StatusQueued       Status = "queued"
	StatusScheduled    Status = "scheduled"
	StatusProvisioning Status = "provisioning"
	StatusRunning      Status = "running"
	StatusSucceeded    Status = "succeeded"
	StatusFailed       Status = "failed"
	StatusCancelled    Status = "cancelled"
	StatusLost         Status = "lost"
)

// ActiveStatuses are the statuses in which a task is somebody's live responsibility: it
// has been handed to a node and neither the node nor the control plane has finished with
// it. They are exactly the statuses the reconciler sweeps.
var ActiveStatuses = []Status{StatusScheduled, StatusProvisioning, StatusRunning}

// AllStatuses lists every legal value of tasks.status.
var AllStatuses = []Status{
	StatusQueued, StatusScheduled, StatusProvisioning, StatusRunning,
	StatusSucceeded, StatusFailed, StatusCancelled, StatusLost,
}

// Valid reports whether s is one of the canonical statuses.
func (s Status) Valid() bool {
	for _, v := range AllStatuses {
		if s == v {
			return true
		}
	}
	return false
}

// Terminal reports whether s is an end state with no outgoing transitions.
func (s Status) Terminal() bool {
	switch s {
	case StatusSucceeded, StatusFailed, StatusCancelled, StatusLost:
		return true
	default:
		return false
	}
}

func (s Status) String() string { return string(s) }

// NodeStatus mirrors the nodes.status column.
type NodeStatus string

// The canonical node statuses.
const (
	NodeOnline      NodeStatus = "online"
	NodeUnreachable NodeStatus = "unreachable"
	NodeOffline     NodeStatus = "offline"
	NodeDraining    NodeStatus = "draining"
)

func (s NodeStatus) String() string { return string(s) }

// Usage is the resource accounting stored in tasks.usage. It mirrors podium.v1.Usage.
type Usage struct {
	CPUSeconds   float64 `json:"cpu_seconds,omitempty"`
	PeakMemoryMB int64   `json:"peak_memory_mb,omitempty"`
	WallMS       int64   `json:"wall_ms,omitempty"`
}

// NodeCapacity is what a node advertises, stored in nodes.capacity. It mirrors
// podium.v1.NodeCapacity.
type NodeCapacity struct {
	MaxTasks int32 `json:"max_tasks,omitempty"`
	CPUCores int32 `json:"cpu_cores,omitempty"`
	MemoryMB int64 `json:"memory_mb,omitempty"`
}

// Task is one row of the tasks table. Spec is the exact JSON stored in tasks.spec.
type Task struct {
	ID          string
	Spec        spec.TaskSpec
	Status      Status
	Priority    int32
	RequestedBy string
	// Playbook is the playbook the conductor ran this task for, empty for a task somebody
	// submitted themselves. It is what keeps a restricted playbook's tasks to its roles.
	Playbook       string
	NodeID         string
	LeaseID        string
	LeaseExpiresAt *time.Time
	Attempts       int32
	MaxAttempts    int32
	CreatedAt      time.Time
	ScheduledAt    *time.Time
	StartedAt      *time.Time
	FinishedAt     *time.Time
	ExitCode       *int32
	Usage          *Usage
	FailureReason  string
	// LastScheduleAttemptAt and QueuedReason are why a queued task is still queued. The
	// scheduler stamps them every time it looks at a task and cannot place it.
	LastScheduleAttemptAt *time.Time
	QueuedReason          string
	// CancelRequestedAt, CancelReason and CancelStatus are the durable stop intent.
	// TransitionTask honours them: a task with one lands in CancelStatus rather than in
	// the succeeded/failed the node's own event implied.
	CancelRequestedAt *time.Time
	CancelReason      string
	CancelStatus      Status
	// SandboxProvider and SandboxID are the sandbox a sandbox node made for the latest
	// attempt, empty on every other node.
	SandboxProvider string
	SandboxID       string
}

// NewTask is the input to CreateTask. An empty ID is minted, a zero MaxAttempts falls back to
// the spec's and then to 1.
type NewTask struct {
	ID          string
	Spec        spec.TaskSpec
	Priority    int32
	RequestedBy string
	MaxAttempts int32
	// Playbook is the conductor's word for which playbook the task is; see Task.Playbook.
	Playbook string
}

// Filter narrows ListTasks. Zero values mean "do not filter on this".
type Filter struct {
	Status      []Status
	NodeID      string
	RequestedBy string
	// Search matches a task whose ID starts with it or whose image contains it,
	// case-insensitively.
	Search string
	// CreatedAfter and CreatedBefore bound the page by creation time — after inclusive,
	// before exclusive. A nil side is unbounded.
	CreatedAfter  *time.Time
	CreatedBefore *time.Time
	// HiddenPlaybooks leaves out the tasks of these playbooks: the restricted ones the caller
	// may not use.
	HiddenPlaybooks []string
}

// Page controls ListTasks pagination. Cursor is the ID returned as nextCursor by the previous
// call; results are newest-first by ID (ULIDs sort by mint time).
type Page struct {
	Limit  int
	Cursor string
}

// Patch carries the optional column updates a transition may apply. A nil field leaves the
// column untouched. Transitioning to queued always clears NodeID, LeaseID and LeaseExpiresAt
// regardless of what the patch says.
type Patch struct {
	StartedAt      *time.Time
	FinishedAt     *time.Time
	ExitCode       *int32
	Usage          *Usage
	FailureReason  *string
	NodeID         *string
	LeaseID        *string
	LeaseExpiresAt *time.Time
	// ReapSandbox, when set, queues the sandbox the task last recorded for deletion in the
	// same transaction, with this reason, so no new attempt is placed while it is uncounted.
	ReapSandbox string
}

// Event is one row of the append-only task_events table.
type Event struct {
	Seq     uint64
	Kind    string
	TS      time.Time
	Payload json.RawMessage
}

// LogChunk is one row of task_log_chunks. Sidecar is empty for the task container itself.
type LogChunk struct {
	Seq     uint64
	Stream  string
	Sidecar string
	TS      time.Time
	Bytes   []byte
	// SourceOffset is how many bytes of this stream the container had produced by the end
	// of this chunk. Bytes may be shorter (redaction rewrites them) or longer (a
	// replacement marker is longer than what it hides), so it is not derivable from them.
	SourceOffset int64
}

// StreamOffsets is how far into a task container's own output the store has committed. It
// is what an adopting node resumes from; a stream nobody wrote is simply zero.
type StreamOffsets struct {
	Stdout int64
	Stderr int64
}

// Node is one row of the nodes table.
type Node struct {
	ID              string
	Name            string
	Tags            []string
	Labels          []string
	Capacity        NodeCapacity
	NodeKeyHash     []byte
	Status          NodeStatus
	Version         string
	LastHeartbeatAt *time.Time
	CreatedAt       time.Time
	// TSStableID is the Tailscale device this node enrolled from, empty when unbound. It is
	// what makes a copied identity.json useless on a different machine.
	TSStableID string
	// Draining is the operator's standing instruction that this node takes no new work. It
	// is a column rather than a status because it must survive both daemons restarting,
	// and because a draining node that disconnects is still draining when it comes back.
	Draining bool
	// MaxTasksOverride is the slot count an operator set from the control plane, nil when
	// they have set none. It is separate from Capacity.MaxTasks because that field is
	// whatever the node last advertised, and every Hello overwrites it.
	MaxTasksOverride *int32
	// SessionServer is the podium-server holding this node's stream, empty when none is.
	// With one server it is that server or nothing; with several it is what lets the others
	// tell a node connected elsewhere from one that is gone.
	SessionServer string
}

// Roles stored on users.roles. The first person to claim the instance is RoleOwner;
// later Google Workspace sign-ins from the same domain are RoleMember. An owner can
// promote a member to RoleAdmin (infra) or RoleOwner (users and infra).
const (
	RoleOwner  = "owner"
	RoleAdmin  = "admin"
	RoleMember = "member"
)

// User is a person the tailnet transport or Google Workspace sign-in has seen. Podium never
// stores a credential for one: identity comes from Tailscale's WhoIs or a Google session, and
// this row only carries what can be attached to a login afterwards.
type User struct {
	Login        string
	DisplayName  string
	Roles        []string
	HostedDomain string
	PictureURL   string
	FirstSeenAt  time.Time
	LastSeenAt   time.Time
}

// Instance is the singleton claim: which Google Workspace owns this control plane, and who
// confirmed it. There is no row until the first successful Claim.
type Instance struct {
	HostedDomain string
	ClaimedBy    string
	ClaimedAt    time.Time
}

// Session is a Google (later: SAML) browser session. The plaintext token is returned once at
// creation and never stored; only its SHA-256 is on this row.
type Session struct {
	ID        string
	Login     string
	ExpiresAt time.Time
	CreatedAt time.Time
}

// ManagedNodeLabel marks a node row that is the server's runner for a cloud sandbox provider
// rather than a machine. The node lists leave such rows out: a provider is shown on the
// Sandboxes screen, not among nodes. See internal/server/sandboxes.
const ManagedNodeLabel = "podium.managed=sandbox"

// Managed reports whether the node is the server's runner for a sandbox provider.
func (n Node) Managed() bool {
	for _, l := range n.Labels {
		if l == ManagedNodeLabel {
			return true
		}
	}
	return false
}

// NewNode is the input to CreateNode. An empty ID is minted.
type NewNode struct {
	ID          string
	Name        string
	Tags        []string
	Labels      []string
	Capacity    NodeCapacity
	NodeKeyHash []byte
	// TSStableID binds the node to the Tailscale device it enrolled from. Empty under the dev
	// transport, where there is no device to bind to.
	TSStableID string
	Status     NodeStatus
	Version    string
}
