// Package profiles is the bot's identity and its playbooks: what a playbook is, how one is
// validated, and how the directory on disk (PODIUM_AGENT_PROFILE_DIR) is loaded.
//
// A playbook declares which image a turn runs, which prompt it is given, which tools it may
// use and which stored secrets it names. Naming a secret here is not a privilege: a task
// spec names secrets the same way and nothing authorises which names a caller may use —
// see docs/security.md. What a playbook file does is decide what THIS bot hands a turn.
package profiles

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	yaml "go.yaml.in/yaml/v3"

	"github.com/podium-ade/podium/internal/agent/mcp"
	"github.com/podium-ade/podium/internal/agent/skills"
	"github.com/podium-ade/podium/internal/version"
	"github.com/podium-ade/podium/pkg/spec"
)

// The range a playbook's priority may sit in. The bound is a guard against a typo rather
// than a scale with meaning: the queue is sorted, so only the ORDER of these numbers matters
// and a thousand steps either side of the default is more than any fleet can distinguish.
const (
	MinPriority = -1000
	MaxPriority = 1000
)

// NameRE constrains a profile name and a playbook name. A playbook name also has to survive being
// typed after a slash in Slack, so it stays lowercase. A personal assistant's stored name is
// generated to match this too. People edit the display name.
var NameRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// PlaybookPrefixRE matches a leading /playbook on a mention. It is anchored at the very start and
// the name must be followed by whitespace or the end of the text, so "/etc/hosts" is not a
// playbook selector.
var PlaybookPrefixRE = regexp.MustCompile(`^/([a-z][a-z0-9-]{0,31})(\s+|$)`)

// AnthropicKeySecret is the reserved secret the conductor attaches to a Claude turn itself.
// A playbook may not name it: the whole point of the reservation is that no playbook file decides
// whether the bot can talk to the model.
const AnthropicKeySecret = "podium.agent.anthropic_api_key"

// AnthropicKeyEnv is where that secret lands in the task container.
const AnthropicKeyEnv = "ANTHROPIC_API_KEY"

// XAIKeySecret is the same reservation for a Grok turn: the xAI credential, which is either
// an API key or the access token of a subscription sign-in. Both are bearer tokens for the
// same endpoint, so there is one secret and not two.
const XAIKeySecret = "podium.agent.xai_api_key"

// XAIKeyEnv is where that secret lands in the task container. It is named for what it holds
// — an xAI credential — and the runtime is what maps it onto the SDK's ANTHROPIC_AUTH_TOKEN
// once it knows the turn is a Grok one.
const XAIKeyEnv = "XAI_API_KEY"

// XAIRefreshSecret is the refresh token of a subscription sign-in. It is stored so a token
// that expires in an hour does not mean a human signs in every hour, and it never leaves
// this host: no turn is ever handed it, and no playbook may name it.
const XAIRefreshSecret = "podium.agent.xai_refresh_token"

// OpenAIKeySecret is the same reservation for an OpenAI turn: an API key, or the access
// token of a ChatGPT / Codex subscription sign-in. Unlike xAI the two are not bearers for
// the same endpoint — a key talks to api.openai.com, a subscription token to ChatGPT's
// Codex backend — but they still share one secret, because a turn spends exactly one of
// them and the conductor is what picks the endpoint.
const OpenAIKeySecret = "podium.agent.openai_api_key"

// OpenAIKeyEnv is where that secret lands in the task container.
const OpenAIKeyEnv = "OPENAI_API_KEY"

// GoogleKeySecret is the same reservation for a Gemini turn: a Gemini API key. There is no
// subscription sign-in for it, so there is no refresh token beside it.
const GoogleKeySecret = "podium.agent.google_api_key"

// GoogleKeyEnv is where that secret lands in the task container. It is the first of the
// names the harness looks for; the runtime names it in the harness config explicitly,
// because a provider with more than one candidate variable is not handed its key otherwise.
const GoogleKeyEnv = "GOOGLE_API_KEY"

// OAuthSecretPrefix is where the conductor keeps the global subscription sign-ins' own
// secrets: their refresh tokens, and the global Claude subscription's access token. None of
// them is ever attached to a turn by name, so no playbook may name one.
const OAuthSecretPrefix = "podium.agent.oauth."

// ClaudeSubscriptionSecret is the global Claude Pro/Max sign-in's access token. It is kept
// beside AnthropicKeySecret, not in it: only the assistant's chats on the chat host spend a
// Claude subscription, through Claude Code, and every other Claude turn needs the API key.
const ClaudeSubscriptionSecret = OAuthSecretPrefix + "anthropic.access_token"

// ClaudeSubscriptionSettingKey is the conductor settings row that describes it, in the shape
// ProviderSettingKey's rows have.
const ClaudeSubscriptionSettingKey = "provider.anthropic.subscription"

// OpenAIRefreshSecret is the refresh token of a ChatGPT / Codex sign-in. Same rule as
// XAIRefreshSecret: reserved, never attached to a turn, never a playbook's to name.
const OpenAIRefreshSecret = "podium.agent.openai_refresh_token"

// MemoryKeySecret is the other reserved secret the conductor attaches itself: the shared
// memory's API key. A playbook may not name it and a playbook cannot opt out of memory — only the
// operator can, by leaving PODIUM_AGENT_MEMORY_URL empty.
const MemoryKeySecret = "podium.agent.memory_api_key"

// GitCapabilityPrefix is the reserved prefix of the per-turn secret that carries a turn's
// authority to mint a GitHub token. The conductor writes one before it creates the task and
// deletes it when the turn ends, so the name is a turn id and never an operator's choice.
//
// A playbook may not name one: the capability is scoped to the repositories the conductor
// signed into it, and a playbook that could name another turn's would be a playbook with
// that turn's repositories. See internal/agent/conductor/gitcred.go.
const GitCapabilityPrefix = "podium.agent.git_capability."

// MemoryKeyEnv is where that secret lands in the task container. The brief's
// memory.api_key_env names it, and the runtime reads it to authenticate its MCP client.
const MemoryKeyEnv = "PODIUM_MEMORY_API_KEY"

// BriefEnv is the env var the brief travels in. A playbook's env: may not set it.
const BriefEnv = "PODIUM_AGENT_TURN"

// DockerHostEnv is what a playbook with `docker: true` gets pointed at its own daemon. A
// playbook without the flag may set it itself — pointing a turn at some other engine is a
// legitimate thing to want, and nothing is attached for it to collide with.
const DockerHostEnv = "DOCKER_HOST"

// Defaults for a playbook.
const (
	DefaultMaxTurns = 50
	DefaultTimeout  = spec.Duration(30 * 60 * 1e9)
)

// DefaultAssistantTimeout bounds one assistant turn when profile.yaml names no timeout.
//
// It exists because NOTHING else bounds one: the assistant has no container and, unlike a
// playbook, no step cap by default. A wall clock is the right shape for that gap — a step
// cap fires mid-answer on a turn that is working, which is the bug that took the cap away,
// while a clock only fires on a turn that is genuinely stuck.
//
// Fifteen minutes is generous by two orders of magnitude: a turn that answers or delegates
// takes seconds. There is deliberately no way to switch it off, because "off" is the state
// this constant exists to stop being the default.
const DefaultAssistantTimeout = spec.Duration(15 * 60 * 1e9)

// filePrefix marks a prompt that lives in its own file, resolved relative to the YAML file
// that names it.
const filePrefix = "file:"

// Profile is the bot: one identity, one agent backend, one model, a set of playbooks.
type Profile struct {
	Name         string `yaml:"name"`
	DisplayName  string `yaml:"display_name"`
	SystemPrompt string `yaml:"system_prompt"`
	Model        string `yaml:"model"`
	// Agent is the backend every playbook runs on unless it names its own. Empty is
	// DefaultAgent, so a profile.yaml written before Grok existed still loads.
	Agent string `yaml:"agent"`
	// Effort is the reasoning effort every playbook runs at unless it names its own. Empty
	// means the model's own default, which is what the provider picks.
	Effort string `yaml:"effort"`
	// DefaultPlaybook is unused. It is still decoded so a profile.yaml that names one
	// continues to load; Select does not fall back to it.
	DefaultPlaybook string `yaml:"default_playbook"`
	// Git is who every playbook's turns commit as unless the playbook names its own. It is
	// the DEFAULT and not the rule: the identity has to match the account behind the token
	// that pushes, and the GitHub token is a per-playbook secret, so a second playbook
	// pushing with a second token needs a persona of its own.
	Git GitPersona `yaml:"git"`
	// Skills is the Agent Skills the ASSISTANT may use — the turn the conductor answers a
	// conversation with, on this host. A playbook names its own; this is the other end of
	// that list and not a default for it, because the two turns are nothing alike: one has
	// a container and a workspace, and this one has a conversation.
	Skills []string `yaml:"skills"`
	// MCPServers is the MCP servers the ASSISTANT may use, by name, out of the registry. Empty
	// is none, and then anything that reaches another system is delegated. A server named here
	// lets a conversation do small things — edit a ticket, read an issue — without starting a
	// container, at the cost of the conductor's own process holding that server's token.
	MCPServers []string `yaml:"mcp_servers"`
	// Timeout bounds one assistant turn on the wall clock. Zero is DefaultAssistantTimeout;
	// unlike MaxTurns there is no "off", because a turn with neither bound has no automatic
	// stop at all.
	Timeout spec.Duration `yaml:"timeout"`
	// MaxTurns caps one assistant turn's steps. UNSET MEANS NO CAP, which is the opposite of
	// a playbook's max_turns and deliberately so: the assistant answers a conversation and
	// delegates, so what is worth bounding is the container it starts rather than the relay
	// that started it, and a cap that fires mid-answer says "I ran out of turns" about a turn
	// that had not failed. An operator who wants a ceiling sets one.
	MaxTurns int `yaml:"max_turns"`

	// Playbooks is every playbooks/*.yaml, keyed by file name without the extension.
	Playbooks map[string]Playbook `yaml:"-"`
	// Dir is where the profile was loaded from.
	Dir string `yaml:"-"`
}

// Assistant is the bot as a CONVERSATION meets it: the turn the conductor runs itself, in
// its own process, with no container around it.
//
// It is NOT a playbook and deliberately has no fields in common with one. A playbook is a
// machine job — an image, a workspace, a Docker daemon, a repository — and the assistant has
// none of those and can never be given them: it runs on the operator's own host, beside the
// master key. What it has is this conversation, a short fixed tool list, memory, and the
// playbooks it may hand work to.
//
// A conversation used to borrow a playbook for its prompt and its model and then have every
// container-shaped field taken away again by the fence. That left one word meaning two
// things, and a chat asking a human to choose a container it would never run in.
// Its prompt is deliberately not here: the assistant IS the profile, so SystemPrompt is
// already what a turn is told about itself, and a copy in a second field would be one of
// them going stale.
type Assistant struct {
	// Skills is the Agent Skills it may use, by name.
	Skills []string
	// MCPServers is the MCP servers it may use, by name.
	MCPServers []string
	// MaxTurns caps its steps, and ZERO means no cap: a step cap fires mid-answer on a turn
	// that is working, which is why it is off unless somebody asks for it.
	MaxTurns int
	// Timeout is the wall clock that bounds a turn instead, always positive. It is what
	// stops a stuck turn running for ever on the conductor's own machine.
	Timeout time.Duration
}

// Assistant is what answers a conversation. Every field comes from profile.yaml itself:
// there is no playbook in this path and nothing to select.
func (p *Profile) Assistant() Assistant {
	return Assistant{
		Skills:     append([]string(nil), p.Skills...),
		MCPServers: append([]string(nil), p.MCPServers...),
		MaxTurns:   p.MaxTurns,
		Timeout:    p.assistantTimeout().Std(),
	}
}

// assistantTimeout is the wall clock, defaulted. Unlike a playbook's it is not applied at
// load: a profile is also written by the API's merge, and defaulting in one path and not the
// other is how two copies of the same document drift.
func (p *Profile) assistantTimeout() spec.Duration {
	if p.Timeout > 0 {
		return p.Timeout
	}
	return DefaultAssistantTimeout
}

// Repo is a repository a playbook's turns get cloned into /workspace.
type Repo struct {
	Name          string `yaml:"name" json:"name"`
	URL           string `yaml:"url" json:"url"`
	DefaultBranch string `yaml:"default_branch" json:"default_branch"`
}

// GitPersona is who a turn's commits are BY: the user.name and user.email the runtime writes
// into every clone it makes.
//
// It has to be an identity GitHub can resolve to an ACCOUNT, and that is a stronger
// requirement than "a well-formed address". GitHub links a commit to an account by this
// email; an @users.noreply.github.com address belonging to no account — which is what the
// runtime's own fallback is — leaves every commit attributed to nobody, and a deployment
// gate that checks the author's access refuses the pull request. The account whose token the
// playbook pushes with is the right answer, as <id>+<login>@users.noreply.github.com.
//
// Empty is allowed and means the runtime's fallback, because a profile written before this
// field existed must still load.
type GitPersona struct {
	Name  string `yaml:"name" json:"name"`
	Email string `yaml:"email" json:"email"`
}

// Set reports whether this persona says anything at all. validate has already refused a
// half-written one, so a persona that is Set always has both halves.
func (g GitPersona) Set() bool { return g != GitPersona{} }

func (g GitPersona) trim() GitPersona {
	return GitPersona{Name: strings.TrimSpace(g.Name), Email: strings.TrimSpace(g.Email)}
}

// validate refuses a persona git could not write and one written only half-way.
func (g GitPersona) validate() []error {
	if !g.Set() {
		return nil
	}
	var errs []error
	if g.Name == "" || g.Email == "" {
		errs = append(errs, errors.New("git needs both name and email, or neither"))
	}
	for _, f := range []struct{ key, value string }{{"name", g.Name}, {"email", g.Email}} {
		if strings.ContainsAny(f.value, "<>\n") {
			errs = append(errs, fmt.Errorf("git %s %q may not hold <, > or a newline: "+
				"git writes the two into a commit header as `Name <email>`", f.key, f.value))
		}
	}
	if g.Email != "" && !strings.Contains(g.Email, "@") {
		errs = append(errs, fmt.Errorf("git email %q is not an address: GitHub links a commit "+
			"to an account by it, so an address that resolves to none attributes the commit "+
			"to nobody", g.Email))
	}
	return errs
}

// GitEnv is the environment git takes an identity from. Every one of these OVERRIDES
// user.name and user.email, which is why a playbook may not set one alongside a persona:
// there would be two answers and the quieter one would win.
var GitEnv = []string{"GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"}

func gitEnvConflicts(env map[string]string, g GitPersona) []error {
	if !g.Set() {
		return nil
	}
	var errs []error
	for _, key := range GitEnv {
		if _, ok := env[key]; ok {
			errs = append(errs, fmt.Errorf("env may not set %s alongside git: it overrides "+
				"user.name and user.email, so the persona would be written and then ignored", key))
		}
	}
	return errs
}

// Playbook is one job the bot can do: which image, which prompt, which tools, which secrets.
type Playbook struct {
	Image        string        `yaml:"image" json:"image"`
	SystemPrompt string        `yaml:"system_prompt" json:"system_prompt"`
	AllowedTools []string      `yaml:"allowed_tools" json:"allowed_tools"`
	MaxTurns     int           `yaml:"max_turns" json:"max_turns"`
	Timeout      spec.Duration `yaml:"timeout" json:"timeout"`
	Model        string        `yaml:"model" json:"model,omitempty"`
	Agent        string        `yaml:"agent" json:"agent,omitempty"`
	Effort       string        `yaml:"effort" json:"effort,omitempty"`
	Labels       []string      `yaml:"labels" json:"labels,omitempty"`
	// Priority is where a turn of this playbook goes in Podium's queue: the scheduler
	// claims higher first and breaks ties by age. Zero is the default and negative is
	// allowed, so a playbook that grinds for two hours can be told to wait behind
	// everything somebody is watching.
	//
	// It is a sort key and not a budget: it changes what runs next when the fleet is full,
	// and nothing at all about what a turn is given or how long it may take.
	Priority  int              `yaml:"priority" json:"priority,omitempty"`
	Resources spec.Resources   `yaml:"resources" json:"resources,omitempty"`
	Secrets   []spec.SecretRef `yaml:"secrets" json:"secrets,omitempty"`
	// UserSecrets are personal secrets of the signed-in person a turn is for. A Slack turn
	// has no person, so a playbook that names any fails that turn. They are not a second
	// copy of secrets: a name here is never a company secret and cannot be podium.agent.*.
	UserSecrets []spec.SecretRef `yaml:"user_secrets,omitempty" json:"user_secrets,omitempty"`
	Repos       []Repo           `yaml:"repos" json:"repos,omitempty"`
	// Git is who this playbook's turns commit as: it overrides the profile's, and unset
	// inherits it. Unset in both leaves the runtime's fallback, which belongs to no GitHub
	// account — see GitPersona for why that is a deployment failure rather than a cosmetic one.
	Git           GitPersona        `yaml:"git" json:"git,omitzero"`
	SlackChannels []string          `yaml:"slack_channels" json:"slack_channels,omitempty"`
	Env           map[string]string `yaml:"env" json:"env,omitempty"`
	// Skills is the Agent Skills a turn of this playbook may use, by name, out of
	// PODIUM_AGENT_SKILLS_DIR on the conductor's host. Nothing is implicit: a playbook that
	// names none gets none, and the harness's own permission map denies every skill it has
	// not been told about — including the ones built into the harness.
	//
	// An Agent Skill is executable content somebody else wrote, and it runs in the turn's
	// container with that turn's credentials. This list is the whole of what decides which
	// ones do. See docs/security.md.
	Skills []string `yaml:"skills" json:"skills,omitempty"`
	// MCPServers is the MCP servers a turn of this playbook may use, by name, out of the
	// registry an operator manages in the web UI. Nothing is implicit here either: a
	// playbook that names none gets none, and the runtime writes the harness exactly the
	// entries the brief carried.
	//
	// A server is somebody else's API with a credential attached, and the tools it exposes
	// run with whatever that credential can do. This list is the whole of what decides
	// which turns get which of them. See docs/security.md.
	MCPServers []string `yaml:"mcp_servers" json:"mcp_servers,omitempty"`
	// Docker gives the turn a real Docker daemon beside it: the conductor attaches a
	// privileged `dind` sidecar and points DOCKER_HOST at it. A playbook needs this to run a
	// dev stack, `docker compose`, or testcontainers.
	//
	// It only works on a node started with --allow-privileged-sidecars, and Podium places
	// on labels alone, so a playbook that sets this must also carry a label its operator put
	// on those nodes. Getting that wrong fails the turn with a message naming the flag
	// rather than hanging.
	Docker bool `yaml:"docker" json:"docker,omitempty"`

	// Browser gives the turn a headless Chrome of its own and the tools to drive it: the
	// conductor adds a browser sidecar and the runtime points an MCP server at it, so the
	// agent navigates, clicks and screenshots rather than shelling out to curl.
	//
	// The browser is a SIDECAR and not something in the image, which is what keeps it
	// isolated: its own container, its own profile, its own network namespace, thrown away
	// with the task. It needs no privilege — unlike `docker`, this asks nothing of the node
	// beyond an ordinary container, so it carries no label requirement.
	Browser bool `yaml:"browser" json:"browser,omitempty"`

	// Desktop gives the turn a desktop a person shares with it: a virtual display, XFCE, one
	// Chromium the agent's browser tools drive, and voxl streaming the display to the chat,
	// where the person watches and can take the mouse. The turn's command runs under
	// podium-desktop, which starts the desktop first; its port is exposed as "desktop" for
	// podium-server to stream (PODIUM_DESKTOP_URL); and the turn waits longer for the next
	// message, since a desktop is something a person keeps working with.
	//
	// Unlike `browser`, the browser is IN the turn's container, not a sidecar: the person
	// sees the same screen the agent drives. A page the browser opens is therefore one
	// process away from the turn's workspace and secrets. The image must carry the desktop:
	// with no `image:` the turn runs podium-agent-runtime-desktop, which `make
	// agent-runtime-desktop` builds and nobody publishes. See docs/agent.md#desktop-true.
	Desktop bool `yaml:"desktop" json:"desktop,omitempty"`

	// Linear marks the one playbook the Linear poller runs: every ticket it finds assigned to the
	// bot's seat. The agent app does not route with it: an issue delegated to the app runs the
	// playbook whose linear_teams and linear_labels claim it, and otherwise the assistant
	// decides. Only a conductor with no host runtime still runs it for the app — a delegation,
	// or an @mention — since there is no assistant there to ask. At most one playbook may set
	// it; zero means the poller has nothing to run, which it says when it starts.
	Linear bool `yaml:"linear" json:"linear,omitempty"`

	// LinearTeams and LinearLabels claim an issue delegated to the Linear agent app, as
	// slack_channels claims a Slack channel. LinearTeams are team keys ("ENG") and LinearLabels
	// label names, both compared without case. A playbook claims a delegated issue when it sets
	// either list, the issue's team is in LinearTeams (or LinearTeams is empty), and one of the
	// issue's labels is in LinearLabels (or LinearLabels is empty). An issue exactly one
	// playbook claims runs that playbook directly; one that several or none claim goes to the
	// assistant, which delegates or asks. Unlike slack_channels, two playbooks may name the
	// same team or label: the overlap is resolved by the assistant, not refused.
	LinearTeams  []string `yaml:"linear_teams" json:"linear_teams,omitempty"`
	LinearLabels []string `yaml:"linear_labels" json:"linear_labels,omitempty"`

	// GitHub marks the playbook a pull-request review runs when no playbook names the pull
	// request's repository in github_repos. It is always on that pull request's menu, and
	// only its answer becomes the review. At most one playbook may set it. Zero, with no
	// github_repos naming the repository either, means a review there is refused.
	GitHub bool `yaml:"github" json:"github,omitempty"`

	// GitHubRepos are the repositories, as owner/name, whose pull requests this playbook
	// reviews instead of the github: true one. A repository may be named by at most one
	// playbook, compared without case, as GitHub compares them.
	GitHubRepos []string `yaml:"github_repos" json:"github_repos,omitempty"`

	// GitHubRequires offers this playbook on a pull request, to a commenter whose role on the
	// repository is at least this: read, triage, write, maintain or admin. Empty is not
	// offered there at all. Anybody the GitHub triggers allow can comment on a pull request,
	// so a playbook that pushes asks for write.
	GitHubRequires string `yaml:"github_requires" json:"github_requires,omitempty"`

	// Interactive lets a turn ask a human a question and wait for the answer in the same
	// container, instead of ending the turn. Off by default: a waiting container still
	// holds a node slot (and a dind sidecar, if the playbook asked for one).
	Interactive bool `yaml:"interactive" json:"interactive,omitempty"`

	// Expose keeps a turn's containers up after it answers, with the named ports published
	// for people to use — the app the turn built, running. It is a task spec's expose,
	// passed through; `from` names the turn's own sidecars, `dind` for what a `docker: true`
	// turn runs under compose. The turn's secrets stay in its environment for as long as
	// the preview is up, so keep the ttl short. See docs/task-spec.md#expose.
	Expose *spec.Expose `yaml:"expose" json:"expose,omitempty"`

	// RunsOn is where this playbook's turns run: "nodes" for the fleet's own machines, a
	// sandbox provider's name, or empty for the conductor's default.
	RunsOn string `yaml:"runs_on,omitempty" json:"runs_on,omitempty"`
	// Sandbox overrides a sandbox provider's settings for this playbook's turns, when they
	// run on that provider: boat's machine type, template and organization, Modal's runtime
	// and environment.
	Sandbox *PlaybookSandbox `yaml:"sandbox,omitempty" json:"sandbox,omitempty"`

	// PersonalAccounts makes this playbook's turns act only as the person who asked, with
	// their own accounts, whatever the organization's identity policy allows (Settings →
	// Identity): its Linear and its GitHub pushes are theirs only, never the Linear app or
	// the GitHub App standing in. A person who has not connected the account is refused and
	// told which one, and a turn with nobody in Podium behind it — a system routine's run,
	// somebody outside Podium answered as Podium, an automatic review — is refused outright.
	// It only ever narrows the policy: nothing here lets a playbook use an account the
	// policy would not. The model key is not an account: it stays the policy's.
	PersonalAccounts bool `yaml:"personal_accounts,omitempty" json:"personal_accounts,omitempty"`

	// Name is the file name without the extension.
	Name string `yaml:"-" json:"-"`
}

// Load reads profile.yaml and every playbooks/*.yaml under dir. Every decode uses
// KnownFields(true), as pkg/spec.ParseTaskSpec does: a misspelt key is an error naming the
// file, not a field that silently does nothing.
func Load(dir string) (*Profile, error) {
	if err := refusePreRenameLayout(dir); err != nil {
		return nil, err
	}
	profilePath := filepath.Join(dir, "profile.yaml")
	p, err := loadProfileFile(profilePath)
	if err != nil {
		return nil, err
	}
	p.Dir = dir

	playbooks, err := loadPlaybooks(filepath.Join(dir, "playbooks"))
	if err != nil {
		return nil, err
	}
	p.Playbooks = playbooks

	if err := p.validate(profilePath); err != nil {
		return nil, err
	}
	return p, nil
}

// refusePreRenameLayout fails when the profile directory is still laid out the way it was
// before Podium's skills became playbooks: a skills/ and no playbooks/. Nothing further down
// would notice. filepath.Glob over a directory that is not there matches nothing and reports
// no error, so the conductor would come up holding an empty profile — or, on the reload path,
// keep answering from the last one it managed to read — and a bot that has quietly lost every
// job it can do because a directory moved under it is the worst outcome available. It is said
// out loud instead, at the one place that reads the directory.
//
// A directory holding both is a rename in progress: playbooks/ is what counts, and the
// leftover skills/ is the operator's to delete when they are ready.
func refusePreRenameLayout(dir string) error {
	if _, err := os.Stat(filepath.Join(dir, "playbooks")); err == nil {
		return nil
	}
	legacy := filepath.Join(dir, "skills")
	if fi, err := os.Stat(legacy); err != nil || !fi.IsDir() {
		return nil
	}
	return fmt.Errorf("%s holds skills/ and no playbooks/: what Podium called a skill is now "+
		"called a playbook, because an Agent Skill is a different thing entirely. Rename %s to "+
		"%s and profile.yaml's default_skill to default_playbook. A chat_default_skill or "+
		"chat_default_playbook has no replacement: a conversation is answered by the assistant, "+
		"which profile.yaml itself describes, and it runs no playbook",
		dir, legacy, filepath.Join(dir, "playbooks"))
}

func loadProfileFile(path string) (*Profile, error) {
	f, err := os.Open(path) //nolint:gosec // the operator's own profile directory
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	dec := yaml.NewDecoder(f)
	dec.KnownFields(true)
	var p Profile
	if err := dec.Decode(&p); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("%s: empty document", path)
		}
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	prompt, err := resolvePrompt(path, p.SystemPrompt)
	if err != nil {
		return nil, err
	}
	p.SystemPrompt = prompt
	p.Git = p.Git.trim()
	return &p, nil
}

func loadPlaybooks(dir string) (map[string]Playbook, error) {
	paths, err := filepath.Glob(filepath.Join(dir, "*.yaml"))
	if err != nil {
		return nil, fmt.Errorf("scan %s: %w", dir, err)
	}
	sort.Strings(paths)
	// Zero files is a fresh install: the assistant still answers chat, and playbooks are
	// created in the UI (or bind-mounted later). A mention with nothing to route to is
	// refused at select time, not at boot.
	out := make(map[string]Playbook, len(paths))
	for _, path := range paths {
		s, err := loadPlaybookFile(path)
		if err != nil {
			return nil, err
		}
		out[s.Name] = s
	}
	return out, nil
}

func loadPlaybookFile(path string) (Playbook, error) {
	name := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if !NameRE.MatchString(name) {
		return Playbook{}, fmt.Errorf("%s: playbook name %q must match %s", path, name, NameRE)
	}
	f, err := os.Open(path) //nolint:gosec // the operator's own profile directory
	if err != nil {
		return Playbook{}, fmt.Errorf("open %s: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	dec := yaml.NewDecoder(f)
	dec.KnownFields(true)
	var s Playbook
	if err := dec.Decode(&s); err != nil {
		if errors.Is(err, io.EOF) {
			return Playbook{}, fmt.Errorf("%s: empty document", path)
		}
		return Playbook{}, fmt.Errorf("%s: %w", path, err)
	}
	s.Name = name
	prompt, err := resolvePrompt(path, s.SystemPrompt)
	if err != nil {
		return Playbook{}, err
	}
	s.SystemPrompt = prompt
	s.applyDefaults()
	if err := s.validate(path); err != nil {
		return Playbook{}, err
	}
	return s, nil
}

// resolvePrompt reads a `file:` prompt relative to the file that names it, or returns an
// inline string unchanged. Either way the result must be non-empty: a prompt is the whole of
// what the bot is told about itself, and an empty one is always a mistake.
func resolvePrompt(owner, value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", fmt.Errorf("%s: system_prompt is required (an inline string, or file:./prompts/x.md)", owner)
	}
	if !strings.HasPrefix(trimmed, filePrefix) {
		return value, nil
	}
	rel := strings.TrimSpace(strings.TrimPrefix(trimmed, filePrefix))
	if rel == "" {
		return "", fmt.Errorf("%s: system_prompt: %q names no file", owner, value)
	}
	path := rel
	if !filepath.IsAbs(path) {
		path = filepath.Join(filepath.Dir(owner), rel)
	}
	raw, err := os.ReadFile(path) //nolint:gosec // the operator's own profile directory
	if err != nil {
		return "", fmt.Errorf("%s: system_prompt: %w", owner, err)
	}
	if strings.TrimSpace(string(raw)) == "" {
		return "", fmt.Errorf("%s: system_prompt: %s is empty", owner, path)
	}
	return string(raw), nil
}

// RuntimeImageRepo is where the published agent runtime images live. The repository name is
// fixed; the tag is this build's own version.
const RuntimeImageRepo = "ghcr.io/podium-ade/podium-agent-runtime"

// LocalRuntimeImage is the tag `make agent-runtime` writes. A node runs tasks on its own
// Docker engine, so a local tag is visible to a task without any registry — which is exactly
// what a development stack wants and exactly what a fleet cannot use.
const LocalRuntimeImage = "podium-agent-runtime:dev"

// LocalDesktopImage is what a desktop playbook runs when it names no image: the tag `make
// agent-runtime-desktop` writes. It has no published counterpart — as built it carries voxl,
// which is GPL-2+ (agent/runtime/desktop/THIRD_PARTY.md) — so every release defaults to it
// too, and a worker elsewhere, or a cloud sandbox, needs `image:` naming one it can pull.
const LocalDesktopImage = "podium-agent-runtime-desktop:dev"

// DesktopPort is the port a desktop playbook's turn exposes voxl on, as "desktop".
const DesktopPort = 6901

// DesktopPortName is the exposed port's name; podium-server streams the port by it.
const DesktopPortName = "desktop"

// TerminalPort is the port a desktop playbook's turn serves its terminal on (ttyd, a tmux
// session in the workspace), exposed as "terminal".
const TerminalPort = 7681

// TerminalPortName is the terminal's exposed port's name; podium-server serves it by it.
const TerminalPortName = "terminal"

// DesktopPorts is every port a desktop playbook's turn exposes for podium-server, by name.
var DesktopPorts = map[string]int{DesktopPortName: DesktopPort, TerminalPortName: TerminalPort}

// releaseVersion matches a version that came from a v* tag, which is the only kind that has a
// published runtime image behind it. GoReleaser sets internal/version.Version to the tag
// without its leading v, so a release reads `0.1.0` or `0.1.0-rc.1`.
//
// It has to be this rather than `!= "dev"`: the Makefile stamps `git describe --tags --always
// --dirty`, so an ordinary local build carries a short commit like `04d190f`, and one made
// after a tag carries `v0.1.0-5-gabc123`. Neither has an image published under it, and both
// would otherwise send a node looking for one.
var releaseVersion = regexp.MustCompile(`^\d+\.\d+\.\d+`)

// DefaultRuntimeImage is the image a playbook that names none will run in: the runtime
// published alongside THIS build, so a conductor and its runtime are a matched pair by
// construction rather than by whoever last edited a tag into a YAML file.
//
// It is why the playbooks Podium ships name no image. `latest` drifts out from under a pinned
// conductor, and a hard-coded version has to be edited every release — a promise to remember
// something, and those are the ones that rot.
func DefaultRuntimeImage() string {
	if releaseVersion.MatchString(version.Version) {
		return RuntimeImageRepo + ":" + version.Version
	}
	return LocalRuntimeImage
}

func (s *Playbook) applyDefaults() {
	if s.MaxTurns == 0 {
		s.MaxTurns = DefaultMaxTurns
	}
	if s.Timeout == 0 {
		s.Timeout = DefaultTimeout
	}
	if strings.TrimSpace(s.Image) == "" {
		s.Image = DefaultRuntimeImage()
		if s.Desktop {
			s.Image = LocalDesktopImage
		}
	}
	s.Git = s.Git.trim()
}

// validateDesktop refuses what a desktop cannot be combined with.
func (s Playbook) validateDesktop() []error {
	if !s.Desktop {
		return nil
	}
	var errs []error
	if s.Browser {
		errs = append(errs, errors.New("desktop and browser cannot both be true: a desktop turn's "+
			"browser is the one on its desktop, which the person sees; browser adds a second, headless one"))
	}
	if s.Expose != nil {
		for name, p := range s.Expose.Ports {
			if _, ours := DesktopPorts[name]; ours {
				errs = append(errs, fmt.Errorf("expose.ports.%s is the desktop's own port when desktop is true", name))
				continue
			}
			for own, port := range DesktopPorts {
				if p.Port == port && p.From == "" {
					errs = append(errs, fmt.Errorf("expose.ports.%s uses port %d, which is the desktop's %s", name, port, own))
				}
			}
		}
	}
	return errs
}

// validateSkills checks an Agent Skills allow-list against the harness's own naming rule and
// the cap. Both lists there are go through it: a playbook's and the assistant's.
//
// It deliberately does NOT check that the named skill exists: the directory it comes from is
// the conductor's configuration, not the profile's, and a profile has to be loadable on a
// machine that has no skills directory at all — a test, a `podium agent` on a laptop, CI. A
// name with nothing behind it fails the turn that wants it, naming the directory, and leaves
// everything else running.
func validateSkills(names []string) []error {
	var errs []error
	if len(names) > skills.MaxSkills {
		errs = append(errs, fmt.Errorf("skills names %d skills; the limit is %d",
			len(names), skills.MaxSkills))
	}
	seen := make(map[string]bool, len(names))
	for _, name := range names {
		if err := skills.ValidateName(name); err != nil {
			errs = append(errs, fmt.Errorf("skills: %w", err))
			continue
		}
		if seen[name] {
			errs = append(errs, fmt.Errorf("skills names %q twice", name))
		}
		seen[name] = true
	}
	return errs
}

// validateMCPServers holds an mcp_servers list to the same rules validateSkills holds a
// skills list to, and for the same reason: a name that is not a name at all is a turn that
// fails on its harness config, and finding that out from a turn is worse than finding it out
// on save. Every list goes through it.
//
// Whether a named server EXISTS is deliberately not checked, exactly as a skill's is not. The
// registry is the conductor's own database, and a profile has to be loadable on a machine
// with no database at all — a test, CI, a laptop. A name with nothing behind it fails the
// turn that wants it, naming the server, and leaves everything else running.
func validateMCPServers(names []string) []error {
	var errs []error
	if len(names) > mcp.MaxServers {
		errs = append(errs, fmt.Errorf("mcp_servers names %d servers; the limit is %d",
			len(names), mcp.MaxServers))
	}
	seen := make(map[string]bool, len(names))
	for _, name := range names {
		if err := mcp.ValidateName(name); err != nil {
			errs = append(errs, fmt.Errorf("mcp_servers: %w", err))
			continue
		}
		if seen[name] {
			errs = append(errs, fmt.Errorf("mcp_servers names %q twice", name))
		}
		seen[name] = true
	}
	return errs
}

// refuseReservedSecrets is the conductor's own namespace: a playbook file does not get to
// name a provider key, the memory key, a GitHub capability, or an MCP token.
func refuseReservedSecrets(field string, refs []spec.SecretRef) []error {
	var errs []error
	for _, ref := range refs {
		switch ref.Name {
		case AnthropicKeySecret, XAIKeySecret, XAIRefreshSecret,
			OpenAIKeySecret, OpenAIRefreshSecret, GoogleKeySecret, MemoryKeySecret:
			errs = append(errs, fmt.Errorf("%s may not name %s: the conductor decides what "+
				"credential a turn gets, from the agent the playbook runs on", field, ref.Name))
		}
		if strings.HasPrefix(ref.Name, OAuthSecretPrefix) {
			errs = append(errs, fmt.Errorf("%s may not name %s: a subscription sign-in is "+
				"spent by the conductor, never handed to a task by name", field, ref.Name))
		}
		if strings.HasPrefix(ref.Name, GitCapabilityPrefix) {
			errs = append(errs, fmt.Errorf("%s may not name %s: a turn's authority to mint "+
				"a GitHub token is written by the conductor, for one turn, and is scoped to the "+
				"repositories that turn's playbook listed", field, ref.Name))
		}
		if spec.IsPersonalModelKeySecret(ref.Name) {
			errs = append(errs, fmt.Errorf("%s may not name %s: a person's model key is spent by "+
				"the conductor on that person's conversations, never handed to a task", field, ref.Name))
		}
		if strings.HasPrefix(ref.Name, mcp.SecretPrefix) || spec.IsPersonalMCPSecret(ref.Name) ||
			spec.IsPersonalMCPOAuthSecret(ref.Name) {
			errs = append(errs, fmt.Errorf("%s may not name %s: an MCP server's token "+
				"comes from mcp_servers, which is what decides whether this playbook has "+
				"that server at all", field, ref.Name))
		}
	}
	return errs
}

func (s Playbook) validate(path string) error {
	var errs []error
	if strings.TrimSpace(s.Image) == "" {
		errs = append(errs, errors.New("image is required"))
	}
	if len(s.AllowedTools) == 0 {
		errs = append(errs, errors.New("allowed_tools is required and must name at least one tool"))
	}
	for _, tool := range s.AllowedTools {
		switch {
		case strings.TrimSpace(tool) == "":
			errs = append(errs, errors.New("allowed_tools holds an empty entry"))
		case !validTool(tool):
			// Loud on purpose. The harness changed and so did the tool names; a playbook
			// carrying the old ones would otherwise run with that tool silently absent.
			errs = append(errs, fmt.Errorf(
				"allowed_tools names %q, which is not a tool this harness has (have %s)",
				tool, strings.Join(Tools, ", ")))
		}
	}
	if s.MaxTurns < 1 {
		errs = append(errs, fmt.Errorf("max_turns must be at least 1, got %d", s.MaxTurns))
	}
	if s.Timeout <= 0 {
		errs = append(errs, fmt.Errorf("timeout must be positive, got %s", s.Timeout))
	}
	if s.Priority < MinPriority || s.Priority > MaxPriority {
		errs = append(errs, fmt.Errorf("priority must be between %d and %d, got %d",
			MinPriority, MaxPriority, s.Priority))
	}
	// A playbook's own triple, checked with its own model. When the playbook names no model the
	// effective one is the profile's, and Profile.validate re-checks it there.
	if err := validateTriple(s.Agent, s.Model, s.Effort); err != nil {
		errs = append(errs, err)
	}
	errs = append(errs, refuseReservedSecrets("secrets", s.Secrets)...)
	errs = append(errs, refuseReservedSecrets("user_secrets", s.UserSecrets)...)
	for _, ref := range s.UserSecrets {
		if strings.HasPrefix(ref.Name, "podium.agent.") || ref.Name == "podium.agent" {
			errs = append(errs, fmt.Errorf("user_secrets may not name %s: that name is reserved for the conductor", ref.Name))
		}
	}
	errs = append(errs, validateSkills(s.Skills)...)
	errs = append(errs, validateMCPServers(s.MCPServers)...)
	errs = append(errs, s.Git.validate()...)
	errs = append(errs, gitEnvConflicts(s.Env, s.Git)...)
	for key := range s.Env {
		if strings.HasPrefix(key, mcp.EnvPrefix) {
			errs = append(errs, fmt.Errorf("env may not set %s: the conductor writes one %s* "+
				"variable per MCP server it delivers", key, mcp.EnvPrefix))
			continue
		}
		switch key {
		case BriefEnv:
			errs = append(errs, fmt.Errorf("env may not set %s: the conductor writes the turn brief", BriefEnv))
		case AnthropicKeyEnv:
			errs = append(errs, fmt.Errorf("env may not set %s: it comes from the %s secret",
				AnthropicKeyEnv, AnthropicKeySecret))
		case XAIKeyEnv:
			errs = append(errs, fmt.Errorf("env may not set %s: it comes from the %s secret",
				XAIKeyEnv, XAIKeySecret))
		case OpenAIKeyEnv:
			errs = append(errs, fmt.Errorf("env may not set %s: it comes from the %s secret",
				OpenAIKeyEnv, OpenAIKeySecret))
		case GoogleKeyEnv:
			errs = append(errs, fmt.Errorf("env may not set %s: it comes from the %s secret",
				GoogleKeyEnv, GoogleKeySecret))
		case MemoryKeyEnv:
			errs = append(errs, fmt.Errorf("env may not set %s: it comes from the %s secret",
				MemoryKeyEnv, MemoryKeySecret))
		case DockerHostEnv:
			if s.Docker {
				errs = append(errs, fmt.Errorf("env may not set %s when docker is true: "+
					"the conductor points it at the sidecar it attaches", DockerHostEnv))
			}
		}
	}
	errs = append(errs, s.validateDesktop()...)
	for _, r := range s.Repos {
		switch {
		case strings.TrimSpace(r.Name) == "":
			errs = append(errs, errors.New("repos[].name is required"))
		case strings.TrimSpace(r.URL) == "":
			errs = append(errs, fmt.Errorf("repo %q has no url", r.Name))
		case strings.TrimSpace(r.DefaultBranch) == "":
			errs = append(errs, fmt.Errorf("repo %q has no default_branch", r.Name))
		}
	}
	for _, ch := range s.SlackChannels {
		if strings.TrimSpace(ch) == "" {
			errs = append(errs, errors.New("slack_channels holds an empty entry"))
		}
	}
	for _, team := range s.LinearTeams {
		if strings.TrimSpace(team) == "" {
			errs = append(errs, errors.New("linear_teams holds an empty entry"))
		}
	}
	for _, label := range s.LinearLabels {
		if strings.TrimSpace(label) == "" {
			errs = append(errs, errors.New("linear_labels holds an empty entry"))
		}
	}
	seenRepos := map[string]bool{}
	for _, r := range s.GitHubRepos {
		key := gitHubRepoKey(r)
		switch {
		case key == "":
			errs = append(errs, fmt.Errorf("github_repos entry %q must be owner/name", r))
		case seenRepos[key]:
			errs = append(errs, fmt.Errorf("github_repos names %s twice", r))
		}
		seenRepos[key] = true
	}
	// The secrets, resources and env of a playbook are validated by exactly the code that
	// validates a task spec's, because that is where they end up.
	if err := ValidateRunsOn(s.RunsOn); err != nil {
		errs = append(errs, err)
	}
	probe := spec.TaskSpec{
		Image:     s.Image,
		Env:       s.Env,
		Secrets:   append(append([]spec.SecretRef(nil), s.Secrets...), s.UserSecrets...),
		Resources: s.Resources,
		Labels:    s.Labels,
		Timeout:   s.Timeout,
	}
	if s.Sandbox != nil {
		probe.Sandbox = &spec.Sandbox{Boat: s.Sandbox.Boat, Modal: s.Sandbox.Modal}
	}
	probe.ApplyDefaults()
	if err := probe.Validate(); err != nil {
		errs = append(errs, err)
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

func (p *Profile) validate(path string) error {
	var errs []error
	if !NameRE.MatchString(p.Name) {
		errs = append(errs, fmt.Errorf("name %q must match %s", p.Name, NameRE))
	}
	if strings.TrimSpace(p.DisplayName) == "" {
		errs = append(errs, errors.New("display_name is required"))
	}
	if strings.TrimSpace(p.Model) == "" {
		errs = append(errs, errors.New("model is required"))
	}
	if err := validateTriple(p.Agent, p.Model, p.Effort); err != nil {
		errs = append(errs, err)
	}
	// Every playbook again, this time with the model, agent and effort a turn of it will
	// actually run: a playbook naming an effort its *inherited* model does not accept is
	// exactly as broken as one naming an effort its own model does not, and only here is
	// the combination known.
	for _, name := range p.PlaybookNames() {
		s := p.Playbooks[name]
		if err := validateTriple(p.AgentFor(s), p.ModelFor(s), p.EffortFor(s)); err != nil {
			errs = append(errs, fmt.Errorf("playbook %q: %w", name, err))
		}
	}
	// default_playbook is a routing hint, not a boot requirement. A fresh install has no
	// playbooks yet; a name that is not loaded is the same as empty — Select returns no
	// playbook and the mention is refused then, with the profile still running.
	// The assistant's own two fields. An absent max_turns and a `max_turns: 0` are the same
	// document to a YAML decoder, and both mean no cap; a negative one is the only shape
	// that can be refused, and it is.
	errs = append(errs, validateSkills(p.Skills)...)
	errs = append(errs, validateMCPServers(p.MCPServers)...)
	errs = append(errs, p.Git.validate()...)
	// The profile's persona against the env of every playbook that INHERITS it. A playbook
	// with its own has already been checked against that one by Playbook.validate, and
	// checking it twice would report the same line twice.
	for _, name := range p.PlaybookNames() {
		s := p.Playbooks[name]
		if s.Git.Set() {
			continue
		}
		for _, err := range gitEnvConflicts(s.Env, p.Git) {
			errs = append(errs, fmt.Errorf("playbook %q: %w", name, err))
		}
	}
	if p.MaxTurns < 0 {
		errs = append(errs, fmt.Errorf("max_turns must be at least 1, got %d", p.MaxTurns))
	}
	if p.Timeout < 0 {
		errs = append(errs, fmt.Errorf("timeout must be positive, got %s", p.Timeout))
	}
	// Two playbooks claiming Linear is ambiguous routing with no tie-breaker at all — a polled
	// ticket and a delegated issue name no playbook — so it is refused at load.
	var linear []string
	for _, name := range p.PlaybookNames() {
		if p.Playbooks[name].Linear {
			linear = append(linear, name)
		}
	}
	if len(linear) > 1 {
		errs = append(errs, fmt.Errorf("playbooks %s all set linear: true; exactly one playbook may, "+
			"because it is what a ticket the Linear poller finds runs",
			strings.Join(linear, ", ")))
	}
	var github []string
	for _, name := range p.PlaybookNames() {
		if p.Playbooks[name].GitHub {
			github = append(github, name)
		}
	}
	if len(github) > 1 {
		errs = append(errs, fmt.Errorf("playbooks %s all set github: true; exactly one playbook may, "+
			"because a pull-request review has no choice of playbook",
			strings.Join(github, ", ")))
	}
	// Two playbooks reviewing one repository is ambiguous routing, refused for the same
	// reason two playbooks claiming one Slack channel are.
	reviewers := map[string]string{}
	for _, name := range p.PlaybookNames() {
		for _, r := range p.Playbooks[name].GitHubRepos {
			key := gitHubRepoKey(r)
			if key == "" {
				continue
			}
			if other, ok := reviewers[key]; ok && other != name {
				errs = append(errs, fmt.Errorf("playbooks %q and %q both review %s in github_repos", other, name, r))
				continue
			}
			reviewers[key] = name
		}
	}
	errs = append(errs, p.validateGitHubMenu()...)
	// Two playbooks claiming one channel is ambiguous routing, and ambiguous routing that
	// resolves by map iteration order is worse than a refusal at start-up.
	claimed := map[string]string{}
	for _, name := range p.PlaybookNames() {
		for _, ch := range p.Playbooks[name].SlackChannels {
			if other, ok := claimed[ch]; ok {
				errs = append(errs, fmt.Errorf("playbooks %q and %q both claim slack channel %s", other, name, ch))
				continue
			}
			claimed[ch] = name
		}
	}
	if err := errors.Join(errs...); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

// GitHubRoles are the roles a person can hold on a GitHub repository, weakest first.
var GitHubRoles = []string{"read", "triage", "write", "maintain", "admin"}

// GitHubRoleAtLeast reports whether role is want or stronger. An unknown role is no role.
func GitHubRoleAtLeast(role, want string) bool {
	have, need := slices.Index(GitHubRoles, role), slices.Index(GitHubRoles, want)
	return have >= 0 && need >= 0 && have >= need
}

// validateGitHubMenu checks what a pull request may be offered. Every playbook on that menu
// works in the session's one workspace snapshot, which is laid out around its first
// repository, so each must name the same first repository as a review playbook: it is then
// offered on the pull requests that review playbook reviews, and nowhere else.
func (p *Profile) validateGitHubMenu() []error {
	var errs []error
	reviewRepos := map[string]bool{}
	anyReviewer := false
	for _, name := range p.PlaybookNames() {
		if s := p.Playbooks[name]; s.Reviews() {
			anyReviewer = true
			reviewRepos[firstRepo(s)] = true
		}
	}
	for _, name := range p.PlaybookNames() {
		s := p.Playbooks[name]
		if s.GitHubRequires == "" {
			continue
		}
		if !slices.Contains(GitHubRoles, s.GitHubRequires) {
			errs = append(errs, fmt.Errorf("playbook %q: github_requires %q must be one of %s",
				name, s.GitHubRequires, strings.Join(GitHubRoles, ", ")))
			continue
		}
		if s.Reviews() {
			errs = append(errs, fmt.Errorf("playbook %q: github_requires is for other playbooks; "+
				"a review playbook is always offered on the pull requests it reviews", name))
			continue
		}
		if anyReviewer && !reviewRepos[firstRepo(s)] {
			errs = append(errs, fmt.Errorf("playbook %q: github_requires needs the same first repository "+
				"as a review playbook, because both work in the pull request's one workspace", name))
		}
	}
	return errs
}

func firstRepo(s Playbook) string {
	if len(s.Repos) == 0 {
		return ""
	}
	return s.Repos[0].URL
}

// LinearPlaybook is the name of the playbook the Linear poller runs, the one marked
// linear: true, or "" when no playbook is. validate has already refused more than one.
func (p *Profile) LinearPlaybook() string {
	for _, name := range p.PlaybookNames() {
		if p.Playbooks[name].Linear {
			return name
		}
	}
	return ""
}

// ClaimsLinear reports whether this playbook's linear_teams and linear_labels claim an issue
// of team (its key) carrying labels. A playbook that sets neither claims nothing.
func (s Playbook) ClaimsLinear(team string, labels []string) bool {
	if len(s.LinearTeams) == 0 && len(s.LinearLabels) == 0 {
		return false
	}
	if len(s.LinearTeams) > 0 && !containsFold(s.LinearTeams, team) {
		return false
	}
	if len(s.LinearLabels) == 0 {
		return true
	}
	for _, l := range labels {
		if containsFold(s.LinearLabels, l) {
			return true
		}
	}
	return false
}

// LinearClaims is every playbook whose Linear rules claim an issue of team carrying labels,
// sorted by name.
func (p *Profile) LinearClaims(team string, labels []string) []string {
	var out []string
	for _, name := range p.PlaybookNames() {
		if p.Playbooks[name].ClaimsLinear(team, labels) {
			out = append(out, name)
		}
	}
	return out
}

// containsFold reports whether list holds want, trimmed and compared without case. An empty
// want is in no list.
func containsFold(list []string, want string) bool {
	want = strings.TrimSpace(want)
	if want == "" {
		return false
	}
	for _, v := range list {
		if strings.EqualFold(strings.TrimSpace(v), want) {
			return true
		}
	}
	return false
}

// GitHubPlaybook is the name of the playbook marked github: true — the review playbook for
// every repository no github_repos names — or "" when none is. validate has already refused
// more than one.
func (p *Profile) GitHubPlaybook() string {
	for _, name := range p.PlaybookNames() {
		if p.Playbooks[name].GitHub {
			return name
		}
	}
	return ""
}

// GitHubPlaybookFor is the name of the playbook that reviews pull requests in repo
// (owner/name): the one naming it in github_repos, else the github: true one, else "".
func (p *Profile) GitHubPlaybookFor(repo string) string {
	if key := gitHubRepoKey(repo); key != "" {
		for _, name := range p.PlaybookNames() {
			for _, r := range p.Playbooks[name].GitHubRepos {
				if gitHubRepoKey(r) == key {
					return name
				}
			}
		}
	}
	return p.GitHubPlaybook()
}

// Reviews reports whether this playbook reviews pull requests in some repository: it is
// the github: true fallback, or names repositories in github_repos.
func (s Playbook) Reviews() bool {
	return s.GitHub || len(s.GitHubRepos) > 0
}

// FirstRepoURL is the URL of the repository a playbook's workspace is laid out around, or
// "" when it names none.
func FirstRepoURL(s Playbook) string { return firstRepo(s) }

// gitHubRepoKey is repo as github_repos compares it: owner/name, trimmed and lowercased,
// with an optional https://github.com/ prefix and .git suffix dropped. "" is not a
// repository.
func gitHubRepoKey(repo string) string {
	r := strings.ToLower(strings.TrimSpace(repo))
	r = strings.TrimPrefix(r, "https://github.com/")
	r = strings.TrimSuffix(strings.TrimSuffix(r, "/"), ".git")
	owner, name, ok := strings.Cut(r, "/")
	if !ok || owner == "" || name == "" || strings.Contains(name, "/") ||
		strings.ContainsAny(r, " \t:") {
		return ""
	}
	return owner + "/" + name
}

// PlaybookNames is every loaded playbook, sorted.
func (p *Profile) PlaybookNames() []string {
	out := make([]string, 0, len(p.Playbooks))
	for name := range p.Playbooks {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

// Selection is what Select decided.
type Selection struct {
	// Playbook is the playbook that will run the turn.
	Playbook Playbook
	// Instruction is the triggering text with a /playbook prefix stripped.
	Instruction string
	// Explicit is true when the caller named the playbook — a /playbook prefix, or a source that
	// chose one itself. In a Slack thread an explicit playbook that disagrees with the session's
	// is refused rather than honoured: one thread, one playbook. In a Linear agent session it
	// runs for that turn alone. A default is never explicit.
	Explicit bool
}

// Routing is what Select decides from.
//
// It describes a TASK: a Slack thread on a conductor with no host runtime, a ticket the Linear
// poller found, or a Linear agent session on a conductor with no host runtime, where there is
// no assistant to answer it. A conversation the assistant answers does not appear here at all:
// the playbooks are what that turn delegates to rather than something a routing rule picks for
// it. (A Linear issue delegated to the app is routed by linear_teams and linear_labels before
// the assistant is asked; see Profile.LinearClaims.)
type Routing struct {
	// Playbook is a playbook the source KNOWS is right, and which no routing rule may
	// second-guess: the Linear poller's linear: true playbook. Empty means the rules decide.
	// Slack and the Linear agent app always leave it empty.
	Playbook string
	// Channel is the routing key matched against a playbook's slack_channels.
	Channel string
	// Text is what the human said, a /playbook prefix included.
	Text string
	// Default is the playbook a source runs when nothing else picked one: the linear: true
	// playbook, for a Linear agent session on a conductor with no host runtime. Unlike
	// Playbook it is not explicit, so a /playbook the human typed comes before it.
	Default string
}

// Select applies the routing rules in order: a playbook the source knows, then a leading
// /playbook the human typed, then the channel's claim, then the source's default. There is
// no profile-wide default playbook: an operator registers the ones the assistant may
// delegate to, and a ticket or /name that matches none of them is refused. An unknown /name
// is deliberately not an error — somebody typing /shrug must not break the bot — it is left
// in the text and falls through.
func (p *Profile) Select(r Routing) Selection {
	if r.Playbook != "" {
		if s, ok := p.Playbooks[r.Playbook]; ok {
			return Selection{Playbook: s, Instruction: strings.TrimSpace(r.Text), Explicit: true}
		}
	}
	if m := PlaybookPrefixRE.FindStringSubmatch(r.Text); m != nil {
		if s, ok := p.Playbooks[m[1]]; ok {
			return Selection{
				Playbook:    s,
				Instruction: strings.TrimSpace(r.Text[len(m[0]):]),
				Explicit:    true,
			}
		}
	}
	instruction := strings.TrimSpace(r.Text)
	if r.Channel != "" {
		for _, name := range p.PlaybookNames() {
			for _, ch := range p.Playbooks[name].SlackChannels {
				if ch == r.Channel {
					return Selection{Playbook: p.Playbooks[name], Instruction: instruction}
				}
			}
		}
	}
	if s, ok := p.Playbooks[r.Default]; ok && r.Default != "" {
		return Selection{Playbook: s, Instruction: instruction}
	}
	return Selection{Instruction: instruction}
}

// ModelFor is the model a playbook runs on: its own if it named one, the profile's otherwise.
func (p *Profile) ModelFor(s Playbook) string {
	if s.Model != "" {
		return s.Model
	}
	return p.Model
}

// Resolve is what a TASK actually runs on: the override, then the playbook, then the profile,
// then the built-in default. It is the ONE place that ordering lives, so the conductor, the
// brief and the credential the turn is handed can never disagree about it.
func (p *Profile) Resolve(s Playbook, o Override) Choice {
	return p.resolve(Choice{Agent: p.AgentFor(s), Model: p.ModelFor(s), Effort: p.EffortFor(s)}, o)
}

// ResolveAssistant is the same for a turn the conductor answers a conversation with. There
// is no playbook in that path, so the starting point is the profile's own triple — which is
// what the assistant is — and the override is the composer's model picker.
func (p *Profile) ResolveAssistant(o Override) Choice {
	return p.resolve(Choice{Agent: p.AgentFor(Playbook{}), Model: p.Model, Effort: p.Effort}, o)
}

// resolve applies an override to a starting triple. Both callers above share it so that
// "picking grok-4.6 means picking Grok" is true of a conversation and of a task alike.
func (p *Profile) resolve(c Choice, o Override) Choice {
	if o.Agent != "" {
		c.Agent = o.Agent
		// A backend the caller chose without naming a model would otherwise keep the model
		// of the backend it came from — grok-4.6 on Claude — which is a request no provider
		// can serve. The new backend's default is the only sane answer.
		if o.Model == "" {
			if b, ok := FindBackend(o.Agent); ok {
				c.Model = b.DefaultModel
			}
		}
	}
	if o.Model != "" {
		c.Model = o.Model
		// The model moved and the backend did not, so follow the model to its own backend.
		// Picking grok-4.6 means picking Grok; there is no other reading.
		if o.Agent == "" {
			if b, ok := backendOf(o.Model); ok {
				c.Agent = b.ID
			}
		}
	}
	if o.Effort != "" {
		c.Effort = o.Effort
	}
	// An inherited effort the newly chosen model does not accept is dropped rather than
	// carried into a request the provider would refuse. Naming one explicitly is checked by
	// ValidateOverride and refused; inheriting one is not the caller's doing.
	if o.Effort == "" && c.Effort != "" {
		if b, ok := FindBackend(c.Agent); ok {
			if m, known := b.FindModel(c.Model); known && !slices.Contains(m.Efforts, c.Effort) {
				c.Effort = ""
			}
		}
	}
	return c
}

// AgentFor is the backend a playbook runs on: its own, then the profile's, then DefaultAgent.
// It never returns "": a turn always runs on something, and the brief says which.
func (p *Profile) AgentFor(s Playbook) string {
	switch {
	case s.Agent != "":
		return s.Agent
	case p.Agent != "":
		return p.Agent
	default:
		return DefaultAgent
	}
}

// GitFor is who a turn of a playbook commits as: the playbook's own persona, then the
// profile's. An empty one is a real answer — it leaves the runtime's fallback in place.
func (p *Profile) GitFor(s Playbook) GitPersona {
	if s.Git.Set() {
		return s.Git
	}
	return p.Git
}

// EffortFor is the reasoning effort a playbook runs at, or "" for the model's own default.
//
// Inheriting the profile's level is safe because validateTriple has already refused the
// combination that would make it wrong — a playbook that switches backend and inherits a level
// its new model does not accept fails to load rather than running at a level nobody chose.
func (p *Profile) EffortFor(s Playbook) string {
	if s.Effort != "" {
		return s.Effort
	}
	return p.Effort
}

// GitHubTokenSecret is the personal secret a connected GitHub account is stored as. A
// playbook that names it in user_secrets opens pull requests as the person who asked.
const GitHubTokenSecret = spec.GitHubAccountSecret

// UsesGitHubAccount reports whether this playbook's turns push as the asker's own GitHub
// account rather than the App.
func (s Playbook) UsesGitHubAccount() bool {
	for _, ref := range s.UserSecrets {
		if ref.Name == GitHubTokenSecret {
			return true
		}
	}
	return false
}
