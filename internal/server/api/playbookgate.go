package api

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

// PlaybookGate keeps a restricted playbook's tasks, and what they produced, to the people its
// roles allow. It has nothing to say about a task somebody submitted themselves (no playbook),
// about machines and the conductor, about owners and admins, or about a deployment where roles
// are not enforced (Google sign-in off, or not claimed yet): RestrictRBAC gates nobody there,
// and neither does this.
//
// A task the caller may not see is not found, rather than forbidden, so its id says nothing.
type PlaybookGate struct {
	store         *store.Store
	googleEnabled bool
}

// NewPlaybookGate returns the gate for a server with or without Google sign-in.
func NewPlaybookGate(st *store.Store, googleEnabled bool) *PlaybookGate {
	return &PlaybookGate{store: st, googleEnabled: googleEnabled}
}

// errHiddenTask is what a hidden task reads as.
var errHiddenTask = fmt.Errorf("task: %w", store.ErrNotFound)

// enforced reports whether roles apply to this caller at all.
func (g *PlaybookGate) enforced(ctx context.Context) (string, bool) {
	if g == nil || g.store == nil || !g.googleEnabled {
		return "", false
	}
	id, ok := transport.From(ctx)
	if !ok || id.Kind != transport.KindUser {
		return "", false
	}
	if _, err := g.store.GetInstance(ctx); err != nil {
		return "", false
	}
	return id.Login, true
}

// rolesEnforced reports whether roles, and so playbook restrictions, apply on this server.
// Where they do not, GetPlaybookScope answers every playbook, less what an outsider rule refuses
// somebody outside Podium.
func (g *PlaybookGate) rolesEnforced(ctx context.Context) bool {
	if g == nil || g.store == nil || !g.googleEnabled {
		return false
	}
	_, err := g.store.GetInstance(ctx)
	return err == nil
}

// Hidden is the playbooks whose tasks the caller may not see; nil when they see every task.
func (g *PlaybookGate) Hidden(ctx context.Context) ([]string, error) {
	login, ok := g.enforced(ctx)
	if !ok {
		return nil, nil
	}
	scope, err := g.store.UserPlaybookScope(ctx, login)
	if err != nil {
		return nil, err
	}
	return scope.Hidden(), nil
}

// MayRead is nil when the caller may see task, and a not-found error otherwise.
func (g *PlaybookGate) MayRead(ctx context.Context, task store.Task) error {
	if task.Playbook == "" {
		return nil
	}
	hidden, err := g.Hidden(ctx)
	if err != nil {
		return err
	}
	if slices.Contains(hidden, task.Playbook) {
		return errHiddenTask
	}
	return nil
}

// MayReadTaskID is MayRead for a task named by id, for what hangs off a task: its events,
// its artifacts.
func (g *PlaybookGate) MayReadTaskID(ctx context.Context, taskID string) error {
	if _, ok := g.enforced(ctx); !ok {
		return nil
	}
	task, err := g.store.GetTask(ctx, taskID)
	if errors.Is(err, store.ErrNotFound) {
		// Nothing to hide: whatever asked for it finds nothing there either.
		return nil
	}
	if err != nil {
		return err
	}
	return g.MayRead(ctx, task)
}
