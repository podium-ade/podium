package conductor

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/podium-ade/podium/internal/agent/store"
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
	// runAs is, for somebody outside Podium, the service account a playbook runs as for them.
	runAs map[string]string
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

// Denied is every playbook MayUse refuses.
func (s PlaybookScope) Denied() []string {
	if s.all {
		return nil
	}
	var out []string
	for _, name := range s.restricted {
		if !slices.Contains(s.usable, name) {
			out = append(out, name)
		}
	}
	return out
}

// MayEdit reports whether the scope may change playbook, given permission to change
// playbooks at all. An open playbook is anybody's who may change playbooks; a restricted one
// is its editing roles'.
func (s PlaybookScope) MayEdit(playbook string) bool {
	return s.all || !slices.Contains(s.restricted, playbook) || slices.Contains(s.editable, playbook)
}

// RunAs is the service account playbook runs as for somebody outside Podium, or "" when it
// runs as Podium for them.
func (s PlaybookScope) RunAs(playbook string) string {
	return s.runAs[playbook]
}

// Restricted reports whether playbook is kept to some roles.
func (s PlaybookScope) Restricted(playbook string) bool {
	return slices.Contains(s.restricted, playbook)
}

func scopeFromProto(p *podiumv1.PlaybookScope) PlaybookScope {
	if p == nil {
		return PlaybookScope{}
	}
	return PlaybookScope{
		all: p.GetAll(), restricted: p.GetRestricted(), usable: p.GetUsable(), editable: p.GetEditable(),
		runAs: p.GetRunAs(),
	}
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
	text := playbookRefusal(playbook, ev.Login == "", c.appName(ctx), err)
	if err != nil {
		c.logger.WarnContext(ctx, "a turn was refused because its playbook access could not be checked",
			"playbook", playbook, "login", ev.Login, "error", err)
	} else {
		c.logger.InfoContext(ctx, "a turn of a restricted playbook was refused",
			"playbook", playbook, "login", ev.Login, "source", src.Kind())
	}
	c.gateDecision(src.Kind(), "playbook_refused")
	c.post(ctx, src, ev.Ref, Outbound{Type: OutFailure, Text: text, Speaker: Speaker{Playbook: playbook}})
	// Declined, not Refused: they are known, and the text above says why. Refused would have
	// Slack and Linear tell a signed-in person to sign in.
	if rerr := src.React(ctx, ev.Ref, ReactionDeclined); rerr != nil {
		c.logger.WarnContext(ctx, "reacting to a refused message failed", "ref", ev.Ref, "error", rerr)
	}
	return false
}

// playbookRefusal is what somebody is told when a playbook won't run for them: what happened,
// and what they can do. Which roles do open it is not said.
//
// Somebody with no Podium account, answered anyway by Settings → Identity, is most often a
// colleague who hasn't signed in yet, not a stranger: they are told to sign in, or to ask a
// teammate. They hold no roles, so they are not told to ask for one.
func playbookRefusal(playbook string, noAccount bool, app string, err error) string {
	switch {
	case err != nil:
		return fmt.Sprintf("I couldn't check your access to `%s` just now, so I didn't run it. Try again in a minute.", playbook)
	case noAccount:
		return fmt.Sprintf("The `%s` playbook only runs for people who use %s. "+
			"Sign in to %s and ask me again, or ask a teammate to run it for you.", playbook, app, app)
	default:
		return fmt.Sprintf("You don't have access to the `%s` playbook. "+
			"Ask an admin to add you to a role that includes it.", playbook)
	}
}

// appName is what this deployment is called in Settings, else Podium.
func (c *Conductor) appName(ctx context.Context) string {
	if name := c.branding(ctx).Deployment; name != "" {
		return name
	}
	return houseName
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

// serviceAccountPrefix starts a service account's login (internal/server/store).
const serviceAccountPrefix = "service:"

// isServiceAccount reports whether login is a service account's.
func isServiceAccount(login string) bool { return strings.HasPrefix(login, serviceAccountPrefix) }

// auditRunAs is the audit action a run as a service account for somebody outside Podium
// records, with who asked and where.
const auditRunAs = "identity.run_as"

// outsiderAsked reports whether ev is somebody outside Podium asking: a speaker on a surface
// who is not a Podium person, as opposed to the organization's own configuration at work.
func outsiderAsked(src Source, ev InboundEvent) bool {
	return ev.Login == "" && !nobodyAsked(src, ev)
}

// outsiderRunAs is the service account playbook runs as for somebody outside Podium, or ""
// to run as Podium. An answer that cannot be read is an error: running as Podium instead
// would be running as somebody other than the admin chose.
func (c *Conductor) outsiderRunAs(ctx context.Context, playbook string) (string, error) {
	scope, err := c.PlaybookScope(ctx, "")
	if err != nil {
		return "", err
	}
	return scope.RunAs(playbook), nil
}

// auditRunAsFor records that a playbook ran as a service account, for whom and where.
func (c *Conductor) auditRunAsFor(ctx context.Context, account, playbook, subject, turnID string, who requester) {
	c.logger.InfoContext(ctx, "a playbook runs as a service account for somebody outside Podium",
		"playbook", playbook, "service_account", account, "requester", who.Name, "via", who.Via,
		"account", who.Account, "turn_id", turnID)
	c.audit(ctx, account, auditRunAs, subject, map[string]any{
		"playbook": playbook, "requester": who.Name, "via": who.Via, "account": who.Account, "turn_id": turnID,
	})
}

// runAsServiceAccount makes a turn of playbook for somebody outside Podium the service
// account's its rule names, when it names one: ev.Login becomes the account's, so the turn has
// its roles, connected accounts and secrets and never anybody's own. They stay who it is for
// (requesterOf reads the speaker, not the account), and the audit log says both. False is a
// turn that must not start, already said where it was asked.
func (c *Conductor) runAsServiceAccount(ctx context.Context, src Source, sess store.Session, ev *InboundEvent, playbook string) bool {
	if !outsiderAsked(src, *ev) {
		return true
	}
	runAs, err := c.outsiderRunAs(ctx, playbook)
	if err != nil {
		c.logger.WarnContext(ctx, "a turn was refused because who its playbook runs as could not be read",
			"playbook", playbook, "error", err)
		c.post(ctx, src, ev.Ref, Outbound{Type: OutFailure, Speaker: Speaker{Playbook: playbook},
			Text: fmt.Sprintf("I could not check who the `%s` playbook runs as just now. Try again in a minute.", playbook)})
		c.finish(ctx, src, ev.Ref, ReactionFailed)
		return false
	}
	if runAs != "" {
		ev.Login = runAs
		c.auditRunAsFor(ctx, runAs, playbook, sess.ID, "", c.requesterOf(ctx, runAs, src, *ev))
	}
	return true
}

// outsiderGrant reports whether a delegation was asked for by somebody outside Podium: a turn
// with a surface account behind it and no Podium login, that is not a routine's.
func (c *Conductor) outsiderGrant(g turnGrant, login string) bool {
	return login == "" && g.requester.Account != "" && !c.isRoutineTurn(g.turnID)
}
