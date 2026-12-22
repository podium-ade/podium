package api

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"connectrpc.com/connect"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/store"
)

// PlaybookScoper answers which playbooks a person may run. *conductor.Conductor satisfies it,
// with podium-server's answer behind it (conductor/playbookaccess.go).
type PlaybookScoper interface {
	PlaybookScope(ctx context.Context, login string) (conductor.PlaybookScope, error)
}

// SetPlaybookScoper turns playbook restrictions on for this API. Without one every playbook
// is everybody's.
func (s *AgentService) SetPlaybookScoper(p PlaybookScoper) { s.scopes = p }

// playbookScope is the caller's. The dev token and a built-in admin or owner run every
// playbook, as podium-server would answer for them anyway.
func (s *AgentService) playbookScope(ctx context.Context) (conductor.PlaybookScope, error) {
	if s.scopes == nil || Infra(ctx) {
		return conductor.EveryPlaybook, nil
	}
	return s.scopeOf(ctx, Login(ctx))
}

// scopeOf is login's, whoever is asking.
func (s *AgentService) scopeOf(ctx context.Context, login string) (conductor.PlaybookScope, error) {
	if s.scopes == nil {
		return conductor.EveryPlaybook, nil
	}
	scope, err := s.scopes.PlaybookScope(ctx, login)
	if err != nil {
		return conductor.PlaybookScope{}, connect.NewError(connect.CodeUnavailable, err)
	}
	return scope, nil
}

// maxChatDelegationsChecked bounds how far back a chat's tasks are read to find the
// playbooks it ran. A conversation with more delegations than this is checked on its most
// recent ones, which is where a newly restricted playbook would be.
const maxChatDelegationsChecked = 500

// chatPlaybooks is every playbook a chat's conversation ran: its own and every task it
// delegated. What those tasks said is in the chat, so the chat is theirs as much as its own.
func (s *AgentService) chatPlaybooks(ctx context.Context, c store.Chat) ([]string, error) {
	if c.SourceKey == "" {
		return nil, nil
	}
	sess, err := s.store.GetSessionByKey(ctx, c.SourceKey)
	if errors.Is(err, store.ErrNotFound) {
		// Nothing has been answered in it yet: no playbook has said anything there.
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	if sess.Playbook != "" {
		out = append(out, sess.Playbook)
	}
	dlgs, err := s.store.SessionDelegations(ctx, sess.ID, maxChatDelegationsChecked)
	if err != nil {
		return nil, err
	}
	for _, d := range dlgs {
		if d.Playbook != "" && !slices.Contains(out, d.Playbook) {
			out = append(out, d.Playbook)
		}
	}
	return out, nil
}

// restrictsAnything reports whether scope keeps anybody out of any playbook, so the common
// case — nothing restricted — costs no reads.
func restrictsAnything(scope conductor.PlaybookScope, names []string) bool {
	for _, n := range names {
		if !scope.MayUse(n) {
			return true
		}
	}
	return false
}

// chatHiddenBy reports whether c ran a playbook scope may not use, and which.
func (s *AgentService) chatHiddenBy(ctx context.Context, scope conductor.PlaybookScope, c store.Chat) (string, error) {
	ran, err := s.chatPlaybooks(ctx, c)
	if err != nil {
		return "", err
	}
	for _, name := range ran {
		if !scope.MayUse(name) {
			return name, nil
		}
	}
	return "", nil
}

// mayReadChatPlaybooks is nil when the caller may read c as far as its playbooks go, and
// NotFound when it ran one their roles do not include: a restricted playbook's output stays
// with its roles, whoever shared the chat.
func (s *AgentService) mayReadChatPlaybooks(ctx context.Context, c store.Chat) error {
	scope, err := s.playbookScope(ctx)
	if err != nil {
		return err
	}
	if !restrictsAnything(scope, s.profilePlaybookNames()) {
		return nil
	}
	hidden, err := s.chatHiddenBy(ctx, scope, c)
	if err != nil {
		return storeError(err)
	}
	if hidden != "" {
		return connect.NewError(connect.CodeNotFound, fmt.Errorf("chat %s: %w", c.ID, store.ErrNotFound))
	}
	return nil
}

// profilePlaybookNames is every playbook the profile has now.
func (s *AgentService) profilePlaybookNames() []string {
	if s.profiles == nil {
		return nil
	}
	p := s.profiles.Current()
	if p == nil {
		return nil
	}
	return p.PlaybookNames()
}
