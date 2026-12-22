package conductor

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// Which playbooks a person may run is podium-server's to decide: it holds the roles, and a
// role names the restricted playbooks its people may use (internal/server/store,
// playbook_access). The conductor asks, per person, and applies the answer wherever a
// playbook is chosen for somebody: the assistant's menu, a /playbook prefix, a Linear claim,
// a Slack channel's playbook, a routine's playbook, a chat started on one.
//
// What nobody in particular asked for is the organization's own configuration and is not
// gated: a pull request opened (Automatic), a ticket the Linear poller found, a system
// routine. Somebody outside Podium is asked about as the empty login, which the server
// answers with the open playbooks alone.

// PlaybookScopes is where the conductor asks. *podium.Client satisfies it.
type PlaybookScopes interface {
	PlaybookScope(ctx context.Context, login string) (*podiumv1.PlaybookScope, error)
}

// PlaybookScope is which playbooks one person may run.
type PlaybookScope struct {
	all        bool
	restricted []string
	usable     []string
	editable   []string
}

// NewPlaybookScope is a scope in which the restricted playbooks are kept to usable (and,
// to change, editable). podium-server's answer is turned into one of these.
func NewPlaybookScope(restricted, usable, editable []string) PlaybookScope {
	return PlaybookScope{restricted: restricted, usable: usable, editable: editable}
}

// EveryPlaybook is the scope of somebody who may run anything: an owner, an admin, the dev
// token, and everybody on a deployment where roles are not enforced.
var EveryPlaybook = PlaybookScope{all: true}

// MayUse reports whether the scope runs playbook, and sees its chats and tasks.
func (s PlaybookScope) MayUse(playbook string) bool {
	return s.all || !slices.Contains(s.restricted, playbook) || slices.Contains(s.usable, playbook)
}

// MayEdit reports whether the scope may change playbook, given permission to change
// playbooks at all. An open playbook is anybody's who may change playbooks; a restricted one
// is its editing roles'.
func (s PlaybookScope) MayEdit(playbook string) bool {
	return s.all || !slices.Contains(s.restricted, playbook) || slices.Contains(s.editable, playbook)
}

// Restricted reports whether playbook is kept to some roles.
func (s PlaybookScope) Restricted(playbook string) bool {
	return slices.Contains(s.restricted, playbook)
}

func scopeFromProto(p *podiumv1.PlaybookScope) PlaybookScope {
	if p == nil {
		return PlaybookScope{}
	}
	return PlaybookScope{all: p.GetAll(), restricted: p.GetRestricted(), usable: p.GetUsable(), editable: p.GetEditable()}
}

// A scope is reused for scopeFresh. When podium-server cannot answer, one up to scopeStale
// old stands in, so a blip does not refuse everybody; past that the turn is refused rather
// than guessed at.
const (
	scopeFresh = 30 * time.Second
	scopeStale = 10 * time.Minute
)

type scopeEntry struct {
	scope PlaybookScope
	at    time.Time
}

type scopeCache struct {
	mu      sync.Mutex
	entries map[string]scopeEntry
}

// ErrPlaybookScopeUnknown is podium-server not answering which playbooks somebody may run,
// with nothing recent enough to stand in.
var ErrPlaybookScopeUnknown = errors.New("conductor: could not check which playbooks this person may run")

// SetPlaybookScopes turns playbook restrictions on. Without it every playbook is everybody's,
// which is what a conductor with no podium-server roles behind it has always done.
func (c *Conductor) SetPlaybookScopes(s PlaybookScopes) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.scopes = s
}

// PlaybookScope is which playbooks login may run. An empty login is somebody outside Podium.
func (c *Conductor) PlaybookScope(ctx context.Context, login string) (PlaybookScope, error) {
	c.mu.Lock()
	src := c.scopes
	c.mu.Unlock()
	if src == nil {
		return EveryPlaybook, nil
	}
	now := c.now()
	c.scopeCache.mu.Lock()
	cached, ok := c.scopeCache.entries[login]
	c.scopeCache.mu.Unlock()
	if ok && now.Sub(cached.at) < scopeFresh {
		return cached.scope, nil
	}
	p, err := src.PlaybookScope(ctx, login)
	if err != nil {
		if ok && now.Sub(cached.at) < scopeStale {
			c.logger.WarnContext(ctx, "podium-server did not say which playbooks somebody may run; using what it said last",
				"login", login, "age", now.Sub(cached.at).Round(time.Second), "error", err)
			return cached.scope, nil
		}
		return PlaybookScope{}, fmt.Errorf("%w: %v", ErrPlaybookScopeUnknown, err)
	}
	scope := scopeFromProto(p)
	c.scopeCache.mu.Lock()
	if c.scopeCache.entries == nil {
		c.scopeCache.entries = map[string]scopeEntry{}
	}
	c.scopeCache.entries[login] = scopeEntry{scope: scope, at: now}
	c.scopeCache.mu.Unlock()
	return scope, nil
}

// nobodyAsked reports whether ev is the organization's own configuration at work rather
// than somebody asking: a pull request opened, a ticket the poller found, a system routine.
func nobodyAsked(src Source, ev InboundEvent) bool {
	if ev.Login != "" {
		return false
	}
	switch {
	case ev.Automatic:
		return true
	case ev.Routine != nil:
		return true
	case src != nil && src.Kind() == SourceLinear && ev.SpeakerProvider == "":
		return true
	}
	return false
}

// eventScope is the scope ev runs under.
func (c *Conductor) eventScope(ctx context.Context, src Source, ev InboundEvent) (PlaybookScope, error) {
	if nobodyAsked(src, ev) {
		return EveryPlaybook, nil
	}
	return c.PlaybookScope(ctx, ev.Login)
}

// mayRunPlaybook is the gate a turn of a playbook passes before anything is spent on it.
// A refusal is said where the message came from, and the turn does not start.
func (c *Conductor) mayRunPlaybook(ctx context.Context, src Source, ev InboundEvent, playbook string) bool {
	scope, err := c.eventScope(ctx, src, ev)
	if err == nil && scope.MayUse(playbook) {
		return true
	}
	text := fmt.Sprintf("The `%s` playbook is kept to some roles, and yours do not include it. "+
		"Ask an admin for a role that can run it.", playbook)
	if err != nil {
		c.logger.WarnContext(ctx, "a turn was refused because its playbook access could not be checked",
			"playbook", playbook, "login", ev.Login, "error", err)
		text = fmt.Sprintf("I could not check whether you may run the `%s` playbook just now. Try again in a minute.", playbook)
	} else {
		c.logger.InfoContext(ctx, "a turn of a restricted playbook was refused",
			"playbook", playbook, "login", ev.Login, "source", src.Kind())
	}
	c.gateDecision(src.Kind(), "playbook_refused")
	c.post(ctx, src, ev.Ref, Outbound{Type: OutFailure, Text: text, Speaker: Speaker{Playbook: playbook}})
	if rerr := src.React(ctx, ev.Ref, ReactionRefused); rerr != nil {
		c.logger.WarnContext(ctx, "reacting to a refused message failed", "ref", ev.Ref, "error", rerr)
	}
	return false
}

// usableMenu is menu without what scope may not run.
func usableMenu(menu []DelegablePlaybook, scope PlaybookScope) []DelegablePlaybook {
	out := make([]DelegablePlaybook, 0, len(menu))
	for _, p := range menu {
		if scope.MayUse(p.Name) {
			out = append(out, p)
		}
	}
	return out
}

// eventMenu is menuFor without the playbooks ev's asker may not run. A scope that cannot be
// read, even from what was said recently (PlaybookScope), offers nothing: which playbooks are
// open is the server's to say too, and the assistant still answers without delegating.
func (c *Conductor) eventMenu(ctx context.Context, src Source, ev InboundEvent) []DelegablePlaybook {
	menu := c.menuFor(src, ev.SourceKey, ev.Role)
	scope, err := c.eventScope(ctx, src, ev)
	if err != nil {
		c.logger.WarnContext(ctx, "offering no playbooks: who may run what could not be read",
			"login", ev.Login, "error", err)
		return nil
	}
	return usableMenu(menu, scope)
}
