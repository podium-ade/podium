package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/podium-ade/podium/internal/server/store/db"
)

// Audit actions written by the control plane. They are the strings that end up in
// audit_log.action, so they are contractual once written.
const (
	ActionSecretSet     = "secret.set"
	ActionSecretDelete  = "secret.delete"
	ActionSecretResolve = "secret.resolve"
	ActionSecretRotate  = "secret.rotate"
	ActionSecretRead    = "secret.read"

	ActionRegistrySet     = "registry.set"
	ActionRegistryDelete  = "registry.delete"
	ActionRegistryResolve = "registry.resolve"

	ActionSandboxProviderSet     = "sandbox_provider.set"
	ActionSandboxProviderDelete  = "sandbox_provider.delete"
	ActionSandboxProviderResolve = "sandbox_provider.resolve"

	ActionUserRoleSet        = "user.role.set"
	ActionUserCustomRolesSet = "user.custom_roles.set"
	ActionRoleCreate         = "role.create"
	ActionRoleUpdate         = "role.update"
	ActionRoleDelete         = "role.delete"
	ActionPlaybookAccessSet  = "playbook.access.set"
	// ActionPlaybookOutsidersSet is SetPlaybookOutsiders.
	ActionPlaybookOutsidersSet = "playbook.outsiders.set"

	ActionServiceAccountCreate = "service_account.create"
	ActionServiceAccountUpdate = "service_account.update"
	ActionServiceAccountDelete = "service_account.delete"
)

// DefaultAuditLimit is how many rows ListAudit returns when the caller asks for none.
const DefaultAuditLimit = 100

// AuditEntry is one row of audit_log. Details is arbitrary JSON and must never carry a
// secret value: a secret audit records names, versions and counts only.
type AuditEntry struct {
	ID      int64
	TS      time.Time
	Actor   string
	Action  string
	Subject string
	Details map[string]any
}

// Audit records one action. It is deliberately not fatal to its caller — an audit write
// that fails must not stop a task from running — so callers log the error and continue.
func (s *Store) Audit(ctx context.Context, actor, action, subject string, details map[string]any) error {
	if action == "" {
		return fmt.Errorf("audit: action is required")
	}
	payload := []byte("{}")
	if len(details) > 0 {
		encoded, err := json.Marshal(details)
		if err != nil {
			return fmt.Errorf("audit %s: marshal details: %w", action, err)
		}
		payload = encoded
	}
	if _, err := s.q.AppendAudit(ctx, db.AppendAuditParams{
		Actor: actor, Action: action, Subject: subject, Details: payload,
	}); err != nil {
		return fmt.Errorf("audit %s: %w", action, err)
	}
	return nil
}

// AuditQuery narrows ListAuditPage. Every empty field means "any".
type AuditQuery struct {
	// Prefixes keeps actions that start with any of them.
	Prefixes []string
	Actor    string
	Subject  string
	// BeforeID keeps entries older than it; zero starts at the newest.
	BeforeID int64
	Limit    int
}

// ListAuditPage returns entries newest first, narrowed by q, and whether older ones match too.
func (s *Store) ListAuditPage(ctx context.Context, q AuditQuery) ([]AuditEntry, bool, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = 50
	}
	limit = min(limit, 200)
	prefixes := q.Prefixes
	if prefixes == nil {
		prefixes = []string{}
	}
	// One more than asked says whether there is another page without counting.
	rows, err := s.q.ListAuditPage(ctx, db.ListAuditPageParams{
		Prefixes: prefixes, Actor: q.Actor, Subject: q.Subject, BeforeID: q.BeforeID, RowLimit: int32(limit + 1),
	})
	if err != nil {
		return nil, false, fmt.Errorf("list audit: %w", err)
	}
	more := len(rows) > limit
	if more {
		rows = rows[:limit]
	}
	out := make([]AuditEntry, 0, len(rows))
	for _, row := range rows {
		entry, err := auditEntry(row)
		if err != nil {
			return nil, false, err
		}
		out = append(out, entry)
	}
	return out, more, nil
}

func auditEntry(row db.AuditLog) (AuditEntry, error) {
	entry := AuditEntry{ID: row.ID, TS: row.Ts.UTC(), Actor: row.Actor, Action: row.Action, Subject: row.Subject}
	if len(row.Details) > 0 {
		if err := json.Unmarshal(row.Details, &entry.Details); err != nil {
			return AuditEntry{}, fmt.Errorf("list audit: decode details of %d: %w", row.ID, err)
		}
	}
	return entry, nil
}

// ListAudit returns the most recent entries, newest first, optionally narrowed to one
// action and one subject. An empty action or subject means "any".
func (s *Store) ListAudit(ctx context.Context, action, subject string, limit int) ([]AuditEntry, error) {
	if limit <= 0 {
		limit = DefaultAuditLimit
	}
	rows, err := s.q.ListAudit(ctx, db.ListAuditParams{
		Action: action, Subject: subject, RowLimit: int32(limit),
	})
	if err != nil {
		return nil, fmt.Errorf("list audit: %w", err)
	}
	out := make([]AuditEntry, 0, len(rows))
	for _, row := range rows {
		entry := AuditEntry{
			ID:      row.ID,
			TS:      row.Ts.UTC(),
			Actor:   row.Actor,
			Action:  row.Action,
			Subject: row.Subject,
		}
		if len(row.Details) > 0 {
			if err := json.Unmarshal(row.Details, &entry.Details); err != nil {
				return nil, fmt.Errorf("list audit: decode details of %d: %w", row.ID, err)
			}
		}
		out = append(out, entry)
	}
	return out, nil
}
