package conductor

// Minting a turn's GitHub credential.
//
// A turn does not carry a GitHub token. It carries a CAPABILITY to ask for one — a string
// this conductor signed, naming the turn and the repositories that turn's playbook listed —
// and its git credential helper redeems that capability every time git asks for a password.
// So a clone at the start of a two-hour turn and a push at the end of it get two different
// tokens, each minted seconds before it is used.
//
// That is the whole reason for the indirection. A GitHub App installation token lives one
// hour and cannot be renewed, and an agent pushes at the END of its turn: a token handed to
// the container at the start would be dead exactly when it mattered.
//
// The capability is SIGNED AND NOT STORED. Three properties fall out of that and all three
// matter:
//
//   - It survives a conductor restart. Turns do — reconcile.go re-attaches to them — and a
//     token kept in a map would not, so a restart would silently cost every running turn its
//     ability to push.
//   - It cannot lie about its scope. The repository list is inside the signature, so a turn
//     that edits its own capability invalidates it rather than widening it.
//   - It is revoked by the turn ending. Mint checks the turn's status in the database, which
//     is the actual truth about whether the turn is still running, rather than a second copy
//     of it that could disagree.

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/agent/github"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
)

// GitTokenEnv holds a turn's minting capability in its container's environment. The
// credential helper reads it at the moment git asks, exactly as the older GITHUB_TOKEN path
// did, so nothing about it reaches an argv or .git/config.
const GitTokenEnv = "PODIUM_GIT_CAPABILITY"

// mintKeyLabel domain-separates the capability's signing key from the conductor's API
// bearer it is derived from. Deriving rather than generating is deliberate: a key made at
// start-up would be a new key after every restart, which is the one property this design
// exists to avoid.
const mintKeyLabel = "podium-git-mint-v1"

var (
	// ErrNoGitApp means this conductor has no GitHub App configured, so there is nothing to
	// mint. A playbook still naming its own podium.agent.github_token is unaffected.
	ErrNoGitApp = errors.New("conductor: this conductor has no GitHub App configured")
	// ErrBadCapability is a capability that is malformed, not signed by this conductor, or
	// signed for a turn that is over. The three are one error on purpose: a caller
	// distinguishing them learns which of its guesses was closest.
	ErrBadCapability = errors.New("conductor: that git capability is not valid for a running turn")
)

// GitScope is what one capability may mint for: the account the App is installed on, and
// the repositories of that account the turn's playbook listed.
//
// It is inside the signature rather than looked up at mint time because a playbook can be
// edited mid-turn. The turn was told to work on the repositories its brief named, and those
// are the ones it should still be able to push to five minutes later.
type GitScope struct {
	Owner string   `json:"owner"`
	Repos []string `json:"repos"`
	// Login is the person whose connected GitHub account this turn pushes as. Empty is the
	// App.
	Login string `json:"login,omitempty"`
}

// GitCredential is one minted token and the identity commits made with it should carry.
type GitCredential struct {
	Token     string
	Username  string
	ExpiresAt time.Time
	Identity  github.Identity
}

// TokenUsername is the username half of an installation token's basic auth. GitHub ignores
// the value and requires the pair, and this is the one it documents.
const TokenUsername = "x-access-token"

// gitScopeOf is the scope a playbook's turns get. An empty scope means the playbook lists no
// repositories, which is not an error: nothing needs minting.
//
// Every repository must belong to ONE owner. A single installation token is scoped to a
// single installation, and the container has one credential helper: two owners would need
// two tokens and there is nowhere to put the second. A playbook that spans two accounts is
// refused here rather than half-working.
func gitScopeOf(playbook profiles.Playbook) (GitScope, error) {
	var scope GitScope
	for _, r := range playbook.Repos {
		owner, name, err := github.SplitRepoURL(r.URL)
		if err != nil {
			return GitScope{}, err
		}
		if scope.Owner == "" {
			scope.Owner = owner
		}
		if !strings.EqualFold(scope.Owner, owner) {
			return GitScope{}, fmt.Errorf("conductor: this playbook's repos span two accounts "+
				"(%s and %s), and one installation token cannot cover both: split the playbook, "+
				"or give it repositories of one owner", scope.Owner, owner)
		}
		scope.Repos = append(scope.Repos, name)
	}
	if len(scope.Repos) == 0 {
		return GitScope{}, nil
	}
	return scope, nil
}

// mintCapability signs one turn's authority to mint. The result travels as a secret; see
// provisionGitCapability.
func (c *Conductor) mintCapability(turnID string, scope GitScope) (string, error) {
	raw, err := json.Marshal(scope)
	if err != nil {
		return "", fmt.Errorf("conductor: encoding a git scope failed: %w", err)
	}
	body := turnID + "." + base64.RawURLEncoding.EncodeToString(raw)
	return body + "." + hex.EncodeToString(c.mintMAC(body)), nil
}

// parseCapability checks the signature and returns what was signed. It does NOT check that
// the turn is still running; Mint does that, against the database.
func (c *Conductor) parseCapability(capability string) (turnID string, scope GitScope, err error) {
	parts := strings.Split(capability, ".")
	if len(parts) != 3 {
		return "", GitScope{}, ErrBadCapability
	}
	mac, err := hex.DecodeString(parts[2])
	if err != nil {
		return "", GitScope{}, ErrBadCapability
	}
	body := parts[0] + "." + parts[1]
	// Constant time: this is a signature check on a value an untrusted container supplies.
	if !hmac.Equal(mac, c.mintMAC(body)) {
		return "", GitScope{}, ErrBadCapability
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return "", GitScope{}, ErrBadCapability
	}
	if err := json.Unmarshal(raw, &scope); err != nil {
		return "", GitScope{}, ErrBadCapability
	}
	if parts[0] == "" || scope.Owner == "" || len(scope.Repos) == 0 {
		return "", GitScope{}, ErrBadCapability
	}
	return parts[0], scope, nil
}

func (c *Conductor) mintMAC(body string) []byte {
	key := sha256.Sum256([]byte(mintKeyLabel + "\x00" + c.mintSecret))
	m := hmac.New(sha256.New, key[:])
	_, _ = m.Write([]byte(body))
	return m.Sum(nil)
}

// MintGitToken redeems a capability for a GitHub installation token.
//
// It is the whole of what a task container may ask this conductor for, and it takes no
// arguments beyond the capability: the scope is what the conductor signed, so a turn cannot
// ask for a repository its playbook never named.
func (c *Conductor) MintGitToken(ctx context.Context, capability string) (GitCredential, error) {
	turnID, scope, err := c.parseCapability(capability)
	if err != nil {
		return GitCredential{}, err
	}
	app := c.githubApp()
	if scope.Login == "" && app == nil {
		return GitCredential{}, ErrNoGitApp
	}
	// The unit of work's own status is the revocation list: one that has finished —
	// succeeded, failed, cancelled, timed out — can no longer mint, without anything
	// having to remember to revoke it. That is what makes this safe to leave unstored.
	running, err := c.workIsRunning(ctx, turnID)
	switch {
	case err != nil:
		return GitCredential{}, err
	case !running:
		return GitCredential{}, ErrBadCapability
	}
	if scope.Login != "" {
		return c.mintUserToken(ctx, turnID, scope)
	}
	token, err := app.Token(ctx, scope.Owner, scope.Repos)
	if err != nil {
		return GitCredential{}, err
	}
	identity, err := app.Identity(ctx)
	if err != nil {
		return GitCredential{}, err
	}
	c.logger.InfoContext(ctx, "minted a github token for a turn",
		"turn_id", turnID, "owner", scope.Owner, "repos", scope.Repos,
		"expires_at", token.ExpiresAt)
	return GitCredential{
		Token:     token.Value,
		Username:  TokenUsername,
		ExpiresAt: token.ExpiresAt,
		Identity:  identity,
	}, nil
}

// GitCapabilitySecret is the name of the secret one turn's capability travels in.
func GitCapabilitySecret(turnID string) string {
	return profiles.GitCapabilityPrefix + turnID
}

// provisionGitCapability signs this turn's capability and registers it as a secret, so it
// reaches the container the way every other credential does: resolved by the control plane
// at assignment and handed to the node, never written into the task spec where anything
// that can read a task could read it too.
//
// It returns the secret's name, or "" when there is nothing to provision — no App, or a
// playbook with no github.com repositories — which is not an error: that is simply a
// playbook still on the older path.
//
// asUser is githubPersona's answer, not the playbook's wish: a playbook that pushes as the
// person can still be written as the App, when the person has not connected GitHub or
// cannot push to its repositories.
func (c *Conductor) provisionGitCapability(
	ctx context.Context, turnID string, playbook profiles.Playbook, login string, asUser bool,
) (string, error) {
	user := asUser
	if c.githubApp() == nil && !user {
		return "", nil
	}
	scope, err := gitScopeOf(playbook)
	if err != nil {
		return "", err
	}
	if user {
		// The person's own token never reaches the container. The turn redeems this
		// capability for one scoped to these repositories, which is why there must be some.
		if len(scope.Repos) == 0 {
			return "", errors.New("conductor: a playbook that pushes as the person who asked " +
				"must list its repos:, because the token a turn gets reaches those and no others")
		}
		if c.mintSecret == "" || c.gitTaskURL == "" {
			return "", errors.New("conductor: a turn that pushes as a person needs a mint secret " +
				"and a task URL to redeem its capability at")
		}
		scope.Login = login
	}
	if len(scope.Repos) == 0 {
		return "", nil
	}
	capability, err := c.mintCapability(turnID, scope)
	if err != nil {
		return "", err
	}
	name := GitCapabilitySecret(turnID)
	if _, err := c.podium.SetSecret(ctx, name, []byte(capability)); err != nil {
		return "", fmt.Errorf("conductor: registering this turn's git capability: %w", err)
	}
	return name, nil
}

// githubPersona is who a turn commits as when its playbook pushes as the asker's own GitHub
// account: the noreply address GitHub links to that account. Nil means the turn writes as
// the App: the playbook does not use the account, or the person cannot be written as.
//
// A person cannot be written as when they have not connected GitHub (or must reconnect it),
// or when their account cannot push to every repository the playbook lists. Either way the
// work is still theirs to ask for, so where this conductor has a GitHub App the turn opens
// its pull request as the App, on their behalf (withRequestedBy says so in the brief). Only
// without an App is it refused. A permission check that fails for any other reason keeps
// the person: it is how this playbook always pushed, and a push they cannot make fails as
// it always did.
//
// The identity policy's github_write moves that line: "app" writes as the App for everybody
// (where there is one), and "person_only" never stands the App in for the person, so a turn
// that cannot be written as them is refused. A turn with nobody behind it writes as the App
// unless the policy is "person_only".
//
// A playbook that requires personal accounts (profiles.Playbook.PersonalAccounts) is
// "person_only" whatever the policy says.
//
// asPodium is a run as Podium (a system routine's, runsAsPodium): it writes as the App
// whatever the policy says, as every other capability of such a run does. A playbook that
// requires personal accounts never gets here as one: personalAccountsOK refused it.
//
// The error is written for the person who asked.
func (c *Conductor) githubPersona(ctx context.Context, login string, playbook profiles.Playbook, asPodium bool) (*BriefGit, error) {
	if !playbook.UsesGitHubAccount() {
		return nil, nil
	}
	policy := c.identityPolicy(ctx).GitHubWrite
	if playbook.PersonalAccounts {
		policy = store.IdentityPersonOnly
	}
	if asPodium {
		policy = store.IdentityApp
	}
	standIn := policy != store.IdentityPersonOnly && c.canWriteAsApp(playbook)
	if turnOwner(login) == "" && policy != store.IdentityApp {
		if standIn {
			c.logger.InfoContext(ctx, "nobody in podium is behind this turn; it writes as the app", "playbook", playbook.Name)
			return nil, nil
		}
		name := displayNameFor("", c.branding(ctx))
		if policy == store.IdentityPersonOnly {
			return nil, fmt.Errorf("this playbook opens pull requests as the person who asked, nobody in %s "+
				"asked, and this %s writes to GitHub only as the person who asked. Ask from the %s web chat instead",
				name, name, name)
		}
		return nil, fmt.Errorf("this playbook opens pull requests as the person who asked, nobody in %s asked, "+
			"and its GitHub App cannot stand in: %s", name, c.whyNotApp(playbook, name))
	}
	if policy == store.IdentityApp {
		if !c.canWriteAsApp(playbook) {
			name := displayNameFor("", c.branding(ctx))
			why := "this " + name + " writes to GitHub only as its GitHub App"
			if asPodium {
				why = "this run acts as " + name + ", which writes to GitHub as its GitHub App"
			}
			return nil, fmt.Errorf("%s, and %s", why, c.whyNotApp(playbook, name))
		}
		c.logger.InfoContext(ctx, "the identity policy writes as the app; the turn writes as the app on their behalf",
			"login", login, "playbook", playbook.Name)
		return nil, nil
	}
	if c.store == nil {
		return nil, errors.New("this conductor has no database, so it cannot find your GitHub account")
	}
	acct, err := c.store.GitHubAccount(ctx, login)
	if errors.Is(err, store.ErrNotFound) {
		if standIn {
			c.logger.InfoContext(ctx, "this person has not connected github; the turn writes as the app on their behalf",
				"login", login, "playbook", playbook.Name)
			return nil, nil
		}
		return nil, errors.New("this playbook opens pull requests as you, and you have not " +
			"connected GitHub. Connect it under Settings → Account, then ask again")
	}
	if err != nil {
		c.logger.ErrorContext(ctx, "reading a github account failed", "login", login, "error", err)
		return nil, errors.New("your GitHub connection could not be read. An operator should check the logs")
	}
	if acct.NeedsReconnect {
		if standIn {
			c.logger.InfoContext(ctx, "this person's github connection needs reconnecting; the turn writes as the app on their behalf",
				"login", login, "playbook", playbook.Name)
			return nil, nil
		}
		return nil, errReconnect
	}
	if app := c.githubApp(); app != nil {
		if scope, err := gitScopeOf(playbook); err == nil && len(scope.Repos) > 0 {
			ok, err := app.CanPush(ctx, scope.Owner, scope.Repos, acct.GitHubLogin)
			switch {
			case err != nil:
				c.logger.WarnContext(ctx, "checking whether a person can push failed; the turn pushes as them",
					"login", login, "github_login", acct.GitHubLogin, "owner", scope.Owner, "error", err)
			case !ok && policy == store.IdentityPersonOnly:
				return nil, fmt.Errorf("this playbook opens pull requests as you, and your GitHub account %s cannot "+
					"push to its repositories", acct.GitHubLogin)
			case !ok:
				c.logger.InfoContext(ctx, "this person cannot push to the playbook's repos; the turn writes as the app on their behalf",
					"login", login, "github_login", acct.GitHubLogin, "owner", scope.Owner, "repos", scope.Repos)
				return nil, nil
			}
		}
	}
	return githubPersonaOf(acct), nil
}

// canWriteAsApp reports whether a playbook's turn could write as the App instead of as the
// person: this conductor has an App, and the playbook names repositories of one owner.
func (c *Conductor) canWriteAsApp(playbook profiles.Playbook) bool {
	if c.githubApp() == nil {
		return false
	}
	scope, err := gitScopeOf(playbook)
	return err == nil && len(scope.Repos) > 0
}

// whyNotApp is why a playbook's turn cannot write as the App (canWriteAsApp is false), for
// the person who asked. name is the deployment's.
func (c *Conductor) whyNotApp(playbook profiles.Playbook, name string) string {
	if c.githubApp() == nil {
		return "no GitHub App is connected to " + name + ". An admin can connect one under " +
			"Organization settings → Connections"
	}
	if _, err := gitScopeOf(playbook); err != nil {
		return "the playbook's repositories belong to more than one GitHub account, and one App token " +
			"covers one. Split the playbook, or give it repositories of one owner"
	}
	return "the playbook lists no repositories, so there is nothing to scope the App's token to. " +
		"Add its repositories to the playbook"
}

func githubPersonaOf(acct store.GitHubAccount) *BriefGit {
	name := acct.Name
	if name == "" {
		name = acct.GitHubLogin
	}
	return &BriefGit{
		Name:  name,
		Email: fmt.Sprintf("%d+%s@users.noreply.github.com", acct.GitHubID, acct.GitHubLogin),
	}
}

// dropGitCapability deletes a turn's capability secret. It is called when the turn ends and
// when the task it was written for never started.
//
// A failure is logged and nothing more: the capability is already useless, because Mint
// refuses one whose turn is no longer running. What is left behind is a row, not an
// authority.
func (c *Conductor) dropGitCapability(ctx context.Context, turnID string, playbook profiles.Playbook) {
	user := playbook.UsesGitHubAccount()
	if c.githubApp() == nil && !user {
		return
	}
	if user {
		c.revokeUserTokens(ctx, turnID)
	}
	name := GitCapabilitySecret(turnID)
	if err := c.podium.DeleteSecret(ctx, name); err != nil {
		c.logger.WarnContext(ctx, "deleting a turn's git capability secret failed; it can no "+
			"longer mint, because the turn is over", "turn_id", turnID, "secret", name, "error", err)
	}
}

// workIsRunning reports whether the unit of work a capability names is still going.
//
// Two tables, because a capability is issued to both: an ordinary turn is a row in turns,
// and a task a host turn delegated is a row in delegations, whose id is what its brief
// carries as the turn id. They share a status vocabulary, so only the lookup differs.
func (c *Conductor) workIsRunning(ctx context.Context, id string) (bool, error) {
	turn, err := c.store.GetTurn(ctx, id)
	switch {
	case err == nil:
		return turn.Status == store.TurnRunning, nil
	case !errors.Is(err, store.ErrNotFound):
		return false, fmt.Errorf("conductor: reading turn %s: %w", id, err)
	}
	dlg, err := c.store.GetDelegation(ctx, id)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return false, nil
	case err != nil:
		return false, fmt.Errorf("conductor: reading delegation %s: %w", id, err)
	}
	return dlg.Status == store.TurnRunning, nil
}

// requestedBy is how a turn's commits and comments name the person they were for when the
// turn writes to GitHub as the App rather than as that person: "Dana Smith <dana@acme.com>",
// or just the login when Podium knows no display name. Empty is a turn with nobody behind it.
func (c *Conductor) requestedBy(ctx context.Context, login string) (name, who string) {
	login = turnOwner(login)
	if login == "" || isServiceAccount(login) {
		// A service account asks for nothing itself: whoever it runs for did (requester).
		return "", ""
	}
	name = login
	if c.store != nil {
		if ids, err := c.store.IdentitiesOf(ctx, []string{login}); err == nil {
			for _, id := range ids {
				if strings.TrimSpace(id.DisplayName) != "" {
					name = strings.TrimSpace(id.DisplayName)
					break
				}
			}
		}
	}
	if name == login {
		return login, login
	}
	return name, fmt.Sprintf("%s <%s>", name, login)
}

// withRequestedBy tells a turn that writes to GitHub as the App who it is writing for. It
// applies when the turn can mint App tokens and does not commit as the person themselves
// (persona == nil): a Slack or web turn by somebody who never connected GitHub or cannot
// push to the repositories, or any turn whose playbook pushes as the App. The App's commits
// would otherwise say nothing about who asked, and on a pull request "Podium did this" is
// not an answer a reviewer can act on.
//
// The commit trailer is enforced, not requested: Brief.RequestedBy is what the runtime's
// commit-msg hook writes onto every commit. A pull request's description is not: it is
// asked for in the brief, in requestedByNote, and nothing checks the pull request after.
//
// r is who the turn is for: somebody who is not a Podium person is named by the name and
// surface their account shows, "Dana (via Slack)".
func (c *Conductor) withRequestedBy(ctx context.Context, b *Brief, login string, r requester, persona *BriefGit) {
	if b == nil || persona != nil || b.GitCredentials == nil {
		return
	}
	name, who := c.requestedBy(ctx, login)
	if who == "" && r.Name != "" {
		name, who = r.label(), r.label()
	}
	if who == "" {
		return
	}
	b.RequestedBy = who
	b.Instruction = strings.TrimRight(b.Instruction, "\n") + "\n\n" +
		requestedByNote(c.githubAppName(ctx), name, who, c.githubHandle(ctx, login))
}

// githubAppName is the App's display name as GitHub shows it on a pull request the App
// opens, so the note names the account a reviewer sees. With no App, or when GitHub cannot
// say, it is the deployment's name. Identity is cached by the client, and MintGitToken has already
// asked for it by the time a turn writes.
func (c *Conductor) githubAppName(ctx context.Context) string {
	app := c.githubApp()
	if app == nil {
		return displayNameFor("", c.branding(ctx))
	}
	id, err := app.Identity(ctx)
	if err != nil || strings.TrimSpace(id.DisplayName) == "" {
		return displayNameFor("", c.branding(ctx))
	}
	return strings.TrimSpace(id.DisplayName)
}

// githubHandle is the GitHub login a person connected, or empty. A person who connected it
// and cannot push is still named by it, so the pull request reaches them on GitHub.
func (c *Conductor) githubHandle(ctx context.Context, login string) string {
	login = turnOwner(login)
	if login == "" || c.store == nil {
		return ""
	}
	acct, err := c.store.GitHubAccount(ctx, login)
	if err != nil {
		return ""
	}
	return acct.GitHubLogin
}

// requestedByNote is the line withRequestedBy adds. Kept separate so a test pins its words.
// app is the GitHub App's display name; handle is the person's GitHub login, when they
// connected one.
func requestedByNote(app, name, who, handle string) string {
	whom := name
	if handle != "" {
		whom = fmt.Sprintf("%s (@%s)", name, handle)
	}
	return fmt.Sprintf("(Note: you write to GitHub as the %s App on behalf of %s. "+
		"Every commit you make gets the trailer `Requested-by: %s`; leave it there. "+
		"Any pull request you open is theirs: end its description with the line "+
		"`Opened by %s on behalf of %s.` "+
		"Say \"requested by %s\" in any comment you write.)", app, name, who, app, whom, name)
}
