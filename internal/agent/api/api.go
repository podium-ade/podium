// Package api is the conductor's own HTTP surface: the AgentService handlers, the bearer
// that guards them, and the health and metrics endpoints. There is no other way in — the
// listener is loopback by default and podium-server is what a browser reaches it through.
package api

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/podium-ade/podium/internal/access"
	"github.com/podium-ade/podium/internal/agent/chat"
	"github.com/podium-ade/podium/internal/agent/config"
	"github.com/podium-ade/podium/internal/agent/memory"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
	"github.com/podium-ade/podium/internal/agent/work"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
)

// LoginHeader is what podium-server's proxy sets to the calling operator's login. Any
// client-supplied copy is stripped there, so what arrives here is the server's word.
const LoginHeader = "X-Podium-Login"

// ScopeHeader is what podium-server's proxy sets so the conductor can tell a shared dev
// token from a signed-in person. The proxy strips any client-supplied copy. ScopeAll is
// the only value that widens a list; anything else, including a missing header, is one
// login's own chats.
const (
	ScopeHeader = "X-Podium-Scope"
	ScopeAll    = "all"
	// InfraHeader is set by podium-server for the dev token and for a built-in admin or
	// owner: somebody who sees everybody's routines and issues. A custom role never sets it.
	InfraHeader = "X-Podium-Infra"
	// PermissionsHeader is what the caller's roles allow, as access.Permissions.Header writes
	// it. podium-server's proxy sets it and strips a client-supplied copy.
	PermissionsHeader = "X-Podium-Permissions"
)

type loginKey struct{}

type scopeKey struct{}

type infraKey struct{}

type permissionsKey struct{}

// RequireBearer refuses everything that does not present the conductor's token, and puts
// the proxied login in the request context. The comparison is constant time: the token is
// the only thing standing between a local process and every session the bot has had.
func RequireBearer(token string, next http.Handler) http.Handler {
	want := []byte("Bearer " + token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := []byte(r.Header.Get("Authorization"))
		if token == "" || subtle.ConstantTimeCompare(got, want) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "unauthenticated", http.StatusUnauthorized)
			return
		}
		login := strings.TrimSpace(r.Header.Get(LoginHeader))
		if login == "" {
			login = "unknown"
		}
		ctx := context.WithValue(r.Context(), loginKey{}, login)
		if strings.TrimSpace(r.Header.Get(ScopeHeader)) == ScopeAll {
			ctx = context.WithValue(ctx, scopeKey{}, ScopeAll)
		}
		if strings.TrimSpace(r.Header.Get(InfraHeader)) == "1" {
			ctx = context.WithValue(ctx, infraKey{}, true)
		}
		if h := strings.TrimSpace(r.Header.Get(PermissionsHeader)); h != "" {
			ctx = context.WithValue(ctx, permissionsKey{}, access.ParseHeader(h))
		}
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// SeesAll reports whether this request is the shared dev token. A signed-in user is not,
// whatever login header they might have hoped to send: the proxy is what sets the scope.
func SeesAll(ctx context.Context) bool {
	v, _ := ctx.Value(scopeKey{}).(string)
	return v == ScopeAll
}

// Infra reports whether this caller is the dev token or a built-in admin or owner, who see
// everybody's routines and issues. Changing an organization-wide setting asks Can instead.
func Infra(ctx context.Context) bool {
	v, _ := ctx.Value(infraKey{}).(bool)
	return v || SeesAll(ctx)
}

// Can reports whether this caller's roles give area at least need. The dev token and a
// built-in admin or owner can do everything; anybody else can do what the proxy said.
func Can(ctx context.Context, area access.Area, need access.Level) bool {
	if Infra(ctx) {
		return true
	}
	p, _ := ctx.Value(permissionsKey{}).(access.Permissions)
	return p.Allows(area, need)
}

// Login is the operator the server says is calling, or "unknown" when a handler was
// reached without the middleware.
func Login(ctx context.Context) string {
	if v, ok := ctx.Value(loginKey{}).(string); ok && v != "" {
		return v
	}
	return "unknown"
}

// SecretStore is the part of the Podium API the settings handlers need. It is an interface
// rather than the client itself so a test needs no control plane, and so this package keeps
// depending on nothing but a name, some bytes and a version.
//
// SecretVersion is what keeps the conductor honest. The secret belongs to the control plane
// and an operator can set or remove it with `podium secret set`/`rm` without the conductor
// hearing about it, so the metadata row here is never taken as proof that a key exists —
// the control plane is asked. ListSecrets carries metadata only; no value is ever read back.
type SecretStore interface {
	SetSecret(ctx context.Context, name string, value []byte) (version int32, err error)
	DeleteSecret(ctx context.Context, name string) error
	SecretVersion(ctx context.Context, name string) (int32, error)
	// SetPersonalSecret stores a secret owned by one login. The conductor uses it for
	// the token a person saved on their own MCP server, so the secret shows on their
	// list and not the company list.
	SetPersonalSecret(ctx context.Context, owner, name string, value []byte) (version int32, err error)
	DeletePersonalSecret(ctx context.Context, owner, name string) error
	// PersonalSecretVersion is the version of one person's secret, or 0 when it is absent.
	PersonalSecretVersion(ctx context.Context, owner, name string) (int32, error)
	// ReadSecret reads back one of the names the conductor keeps for itself, such as a
	// saved connection's credentials. See spec.ConductorMayRead.
	ReadSecret(ctx context.Context, owner, name string) ([]byte, error)
}

// AgentServiceOptions is what the handlers need. Everything but Store and Secrets is
// optional; without Secrets the settings RPCs answer FailedPrecondition rather than panic.
type AgentServiceOptions struct {
	Store *store.Store
	// Brand is what this deployment is called right now, empty when it was never renamed.
	// Optional: what the service tells people says "Podium" without it.
	Brand   func(ctx context.Context) string
	Secrets SecretStore
	// Model is the model reported by GetSettings when no profile is loaded. The profile's
	// own model wins when there is one, because it is what a turn will actually run.
	Model string
	// AnthropicBaseURL is where SetProviderKey validates an Anthropic key.
	AnthropicBaseURL string
	// XAIBaseURL is where it validates an xAI credential, key or token.
	XAIBaseURL string
	// XAIOAuthIssuer, XAIOAuthClientID and XAIOAuthScopes configure the subscription
	// sign-in. An empty client id means this control plane offers API keys only, which is
	// a supported configuration and not an error.
	XAIOAuthIssuer   string
	XAIOAuthClientID string
	XAIOAuthScopes   string
	// OpenAIBaseURL is where SetProviderKey validates an OpenAI API key.
	OpenAIBaseURL string
	// OpenAICodexBaseURL is where a ChatGPT / Codex subscription token is validated.
	OpenAICodexBaseURL string
	// OpenAIOAuthIssuer and OpenAIOAuthClientID configure the ChatGPT subscription
	// sign-in. An empty client id means API keys only.
	OpenAIOAuthIssuer   string
	OpenAIOAuthClientID string
	// AnthropicOAuth* configure the Claude subscription sign-in. An empty client id is API
	// keys only, and so is ClaudeAgent false: a Claude sign-in is only offered where the
	// chat host can run Claude Code, the one place it is spent.
	AnthropicOAuthClientID     string
	AnthropicOAuthAuthorizeURL string
	AnthropicOAuthTokenURL     string
	AnthropicOAuthRedirectURI  string
	AnthropicOAuthScopes       string
	ClaudeAgent                bool
	// GoogleBaseURL is where SetProviderKey validates a Gemini API key.
	GoogleBaseURL string
	// GitHubURL and GitHubAPIURL are where a person's GitHub account is connected. Empty
	// means github.com.
	GitHubURL    string
	GitHubAPIURL string
	// HTTPClient validates the key. Nil means a client with a timeout of its own.
	HTTPClient *http.Client
	// Memory is the shared-memory client. Nil is a supported configuration: the three
	// memory RPCs then answer FailedPrecondition and the UI says memory is not configured.
	Memory memory.Client
	// SkillsDir is PODIUM_AGENT_SKILLS_DIR: the Agent Skills on this host. Empty means this
	// conductor delivers no skills, and a playbook that names one fails that turn.
	SkillsDir string
	// Profiles is the profile in force, swapped when the directory is re-read or an override
	// changes. Nil makes the playbook and profile RPCs answer FailedPrecondition.
	Profiles *profiles.Live
	// ProfileDir is PODIUM_AGENT_PROFILE_DIR, the directory Profiles' file half was read
	// from. It is what ReloadProfileDir re-reads. Empty means this conductor has no
	// directory to go back to and that RPC answers FailedPrecondition.
	ProfileDir string
	// Chat is the web chat's write path and live fan-out. Nil makes the chat RPCs answer
	// FailedPrecondition.
	Chat ChatSource
	// Tasks stops a running Podium task. DeleteChat uses it so a conversation that still
	// has a turn in flight does not leave a container running after it is gone. Nil is a
	// supported configuration: tests that never start a turn omit it.
	Tasks TaskCanceller
	// Turns stops the work a conversation owns that no task id can reach: the host turn
	// answering it, which runs in this process, and the tasks that turn delegated. Nil is
	// a conductor with no host turns, and DeleteChat then has nothing extra to stop.
	Turns TurnStopper
	// Deliveries retries a bot answer's failed deliveries to Slack or GitHub. Nil turns
	// RetryChatDelivery off (Unimplemented).
	Deliveries DeliveryRetrier
	// Canceller stops the turn answering a chat (CancelChatTurn). Nil refuses that RPC.
	Canceller ChatTurnCanceller
	// Auditor writes sharing decisions to the control plane's audit_log. Nil writes nothing.
	Auditor ChatAuditor
	// Slack lists the channels the bot is in, so ListSlackChannels can seed the catalogue
	// before the first mention. Nil means this conductor has no Slack source.
	Slack SlackDirectory
	// Linear lists the Linear workspace's teams and labels for the playbook editor. Nil is a
	// conductor that offers none, and the editor takes typed values.
	Linear LinearDirectory
	// LinearIssues reads the Linear issues a chat names for the people who could see them in
	// Linear (GetLinearIssues). Nil describes none, and a chat draws identifiers as text.
	LinearIssues LinearIssueReader
	// WorkSources are the issue trackers the Issues view lists (ListWorkItems), one per
	// provider. None lists nothing.
	WorkSources []work.Source
	Logger      *slog.Logger
	// Env is the connection configuration the process was started with, before a saved
	// connection replaced it. Running is what this process actually opened. GetConnections
	// uses the two to say whether a restart is still owed. The zero value is an install
	// with nothing configured, which is what tests that never touch connections want.
	Env     config.Config
	Running config.Config
	// Connections switches the running conductor to a saved Slack pair, GitHub App or
	// Linear app, so a save takes effect without a restart. Nil leaves the change for the
	// next start, and restart_required says so.
	Connections ConnectionApplier
}

// ConnectionApplier is the part of the conductor that holds Slack, GitHub and Linear open.
type ConnectionApplier interface {
	// Check tries the Slack pair, GitHub App and Linear app in cfg against Slack, GitHub
	// and Linear, where they differ from what is running. It is how a mistyped token is
	// refused at save rather than found by the conductor failing to connect with it. What
	// it learned on the way comes back, to be saved with the connection.
	Check(ctx context.Context, cfg config.Config) (Checked, error)
	// Apply rereads the saved connections and swaps in whatever changed. Turns in flight
	// keep running. On success it calls SetRunning with what it switched to.
	Apply(ctx context.Context) error
}

// Checked is what Check learned about the connections it tried.
type Checked struct {
	// Linear is who the Linear app signs in as. Nil when the app was not tried, because
	// none is configured or it is the one already running.
	Linear *LinearApp
}

// LinearApp is the Linear app user and workspace a client id and secret sign in as.
type LinearApp struct {
	UserID             string
	UserName           string
	OrganizationID     string
	OrganizationName   string
	OrganizationURLKey string
}

// AgentService implements podium.agent.v1.AgentService.
type AgentService struct {
	store              *store.Store
	env                config.Config
	connections        ConnectionApplier
	secrets            SecretStore
	model              string
	baseURL            string
	xaiBaseURL         string
	openaiBaseURL      string
	openaiCodexBaseURL string
	googleBaseURL      string
	githubURL          string
	githubAPIURL       string
	// oauth is one client per provider that has one configured, keyed by provider name. A
	// provider with no entry offers API keys only.
	oauth      map[string]oauthSession
	http       *http.Client
	memory     memory.Client
	skillsDir  string
	profiles   *profiles.Live
	profileDir string
	chat       ChatSource
	tasks      TaskCanceller
	turns      TurnStopper
	deliveries DeliveryRetrier
	canceller  ChatTurnCanceller
	auditor    ChatAuditor
	logger     *slog.Logger
	brand      func(context.Context) string
	// scopes answers which playbooks a person may run; nil restricts nothing.
	scopes PlaybookScoper
	// serviceAccounts says who may manage a service account's connections; nil refuses for_login.
	serviceAccounts ServiceAccounts

	// connMu guards running and slack, which Connections swaps when a saved Slack pair or
	// GitHub App is applied. Read them through runningConfig and slackDirectory.
	connMu  sync.Mutex
	running config.Config
	slack   SlackDirectory
	// linear is fixed for the process: it asks whichever Linear app is running when called.
	linear LinearDirectory
	// linearIssues is AgentServiceOptions.LinearIssues.
	linearIssues LinearIssueReader
	// workSources is AgentServiceOptions.WorkSources.
	workSources []work.Source

	// flows are the subscription sign-ins this process has started and not finished, and
	// mcpFlows the MCP ones. Two maps rather than one because they are two different flows
	// — a device code and an authorization code — and nothing ever looks a sign-in up
	// without already knowing which kind it wanted.
	//
	// Both are process memory on purpose. A flow is a few hundred bytes with a PKCE
	// verifier in it, it is worthless thirty minutes later, and a restart mid-sign-in
	// should invalidate it rather than resume it.
	flowMu      sync.Mutex
	flows       map[string]*oauthFlow
	mcpFlows    map[string]*mcpFlow
	githubFlows map[string]*githubFlow

	// writeMu serialises the read-validate-write of an override or an MCP registration, so
	// two browsers saving at once cannot each validate against a set the other is changing.
	// An MCP write holds it across the call that stores the token in the control plane,
	// which is what keeps "is this name taken" and "write this secret" one decision rather
	// than two.
	writeMu sync.Mutex
	// stale is why the last rebuild of the profile failed, or "". GetProfile reports it:
	// a conductor running a profile older than its stored overrides has to say so.
	stale atomic.Pointer[string]

	// routineMu guards the scheduler routines.go reaches, which is built after the service
	// and handed to it by SetRoutines.
	routineMu     sync.Mutex
	routineRunner RoutineRunner

	// keys is keyhealth.go's: who to tell when a stored key stops working.
	keys keyHealth
}

// appName is what this deployment is called now: its display name, or "Podium" when it was
// never renamed.
func (s *AgentService) appName(ctx context.Context) string {
	if s.brand != nil {
		if name := strings.TrimSpace(s.brand(ctx)); name != "" {
			return name
		}
	}
	return "Podium"
}

// NewAgentService returns the handlers.
func NewAgentService(opts AgentServiceOptions) *AgentService {
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: validateTimeout}
	}
	if opts.AnthropicBaseURL == "" {
		opts.AnthropicBaseURL = config.DefaultAnthropicBaseURL
	}
	if opts.XAIBaseURL == "" {
		opts.XAIBaseURL = config.DefaultXAIBaseURL
	}
	if opts.XAIOAuthIssuer == "" {
		opts.XAIOAuthIssuer = config.DefaultXAIOAuthIssuer
	}
	if opts.XAIOAuthScopes == "" {
		opts.XAIOAuthScopes = config.DefaultXAIOAuthScopes
	}
	if opts.OpenAIBaseURL == "" {
		opts.OpenAIBaseURL = config.DefaultOpenAIBaseURL
	}
	if opts.OpenAICodexBaseURL == "" {
		opts.OpenAICodexBaseURL = config.DefaultOpenAICodexBaseURL
	}
	if opts.OpenAIOAuthIssuer == "" {
		opts.OpenAIOAuthIssuer = config.DefaultOpenAIOAuthIssuer
	}
	if opts.GoogleBaseURL == "" {
		opts.GoogleBaseURL = config.DefaultGoogleBaseURL
	}
	if opts.GitHubURL == "" {
		opts.GitHubURL = defaultGitHubURL
	}
	if opts.GitHubAPIURL == "" {
		opts.GitHubAPIURL = defaultGitHubAPIURL
	}
	oauth := map[string]oauthSession{}
	// newOAuthClient / newCodexClient return nil without a client id, and a nil entry is
	// never stored: the map having no key for a provider is what "API keys only" means
	// to oauthFor.
	if c := newOAuthClient(opts.XAIOAuthIssuer, opts.XAIOAuthClientID, opts.XAIOAuthScopes,
		opts.HTTPClient); c != nil {
		oauth[ProviderXAI] = c
	}
	if c := newCodexClient(opts.OpenAIOAuthIssuer, opts.OpenAIOAuthClientID, opts.HTTPClient); c != nil {
		oauth[ProviderOpenAI] = c
	}
	if opts.ClaudeAgent {
		if c := newClaudeClient(opts.AnthropicOAuthClientID, opts.AnthropicOAuthAuthorizeURL,
			opts.AnthropicOAuthTokenURL, opts.AnthropicOAuthRedirectURI, opts.AnthropicOAuthScopes,
			opts.HTTPClient); c != nil {
			oauth[ProviderAnthropic] = c
		}
	}
	return &AgentService{
		store:              opts.Store,
		env:                opts.Env,
		running:            opts.Running,
		connections:        opts.Connections,
		secrets:            opts.Secrets,
		model:              opts.Model,
		baseURL:            opts.AnthropicBaseURL,
		xaiBaseURL:         opts.XAIBaseURL,
		githubURL:          strings.TrimSuffix(opts.GitHubURL, "/"),
		githubAPIURL:       strings.TrimSuffix(opts.GitHubAPIURL, "/"),
		openaiBaseURL:      opts.OpenAIBaseURL,
		openaiCodexBaseURL: opts.OpenAICodexBaseURL,
		googleBaseURL:      opts.GoogleBaseURL,
		oauth:              oauth,
		http:               opts.HTTPClient,
		memory:             opts.Memory,
		skillsDir:          opts.SkillsDir,
		profiles:           opts.Profiles,
		profileDir:         opts.ProfileDir,
		chat:               opts.Chat,
		tasks:              opts.Tasks,
		turns:              opts.Turns,
		deliveries:         opts.Deliveries,
		canceller:          opts.Canceller,
		auditor:            opts.Auditor,
		slack:              opts.Slack,
		linear:             opts.Linear,
		linearIssues:       opts.LinearIssues,
		workSources:        opts.WorkSources,
		logger:             opts.Logger,
		brand:              opts.Brand,
	}
}

// SetRunning records the connections the conductor now holds open: the configuration it
// is running and its Slack source, nil when Slack is off.
func (s *AgentService) SetRunning(cfg config.Config, slack SlackDirectory) {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	s.running = cfg
	s.slack = slack
}

func (s *AgentService) runningConfig() config.Config {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	return s.running
}

func (s *AgentService) slackDirectory() SlackDirectory {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	return s.slack
}

// currentModel is the model a turn would run on: the profile's, which an operator can
// change on the Profile screen, and only then the one this process was configured with.
func (s *AgentService) currentModel() string {
	if p := s.profiles.Current(); p != nil && p.Model != "" {
		return p.Model
	}
	return s.model
}

// ListSessions returns conversations newest first.
func (s *AgentService) ListSessions(
	ctx context.Context, req *connect.Request[agentv1.ListSessionsRequest],
) (*connect.Response[agentv1.ListSessionsResponse], error) {
	page := req.Msg.GetPage()
	rows, next, err := s.store.ListSessions(ctx, Login(ctx), SeesAll(ctx), int(page.GetLimit()), page.GetCursor(),
		req.Msg.GetSection())
	if errors.Is(err, store.ErrInvalidSection) {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}
	if err != nil {
		return nil, storeError(err)
	}
	names := s.slackNames(ctx)
	out := make([]*agentv1.Session, 0, len(rows))
	for _, r := range rows {
		p := sessionToProto(r, names)
		if SeesAll(ctx) && p.ChatId != "" {
			// The dev token is the operator: an owner of everything it can see.
			p.MyRole = store.RoleOwner
		}
		out = append(out, p)
	}
	return connect.NewResponse(&agentv1.ListSessionsResponse{Sessions: out, NextCursor: next}), nil
}

// GetSession reads one session by id.
func (s *AgentService) GetSession(
	ctx context.Context, req *connect.Request[agentv1.GetSessionRequest],
) (*connect.Response[agentv1.GetSessionResponse], error) {
	id := req.Msg.GetSessionId()
	if id == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("get session: session_id is required"))
	}
	row, err := s.store.GetSession(ctx, id)
	if err != nil {
		return nil, storeError(err)
	}
	ok, err := s.mayReadSession(ctx, row)
	if err != nil {
		return nil, storeError(err)
	}
	if !ok {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("%w: session %s", store.ErrNotFound, id))
	}
	return connect.NewResponse(&agentv1.GetSessionResponse{Session: sessionToProto(row, s.slackNames(ctx))}), nil
}

// ListTurns returns one session's turns, newest first.
func (s *AgentService) ListTurns(
	ctx context.Context, req *connect.Request[agentv1.ListTurnsRequest],
) (*connect.Response[agentv1.ListTurnsResponse], error) {
	id := req.Msg.GetSessionId()
	if id == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("list turns: session_id is required"))
	}
	sess, err := s.store.GetSession(ctx, id)
	if err != nil {
		return nil, storeError(err)
	}
	ok, err := s.mayReadSession(ctx, sess)
	if err != nil {
		return nil, storeError(err)
	}
	if !ok {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("%w: session %s", store.ErrNotFound, id))
	}
	rows, err := s.store.ListTurns(ctx, id, int(req.Msg.GetLimit()))
	if err != nil {
		return nil, storeError(err)
	}
	// In a Linear issue's conversation the task of a turn the caller did not run is its
	// runner's, as its tool calls are in the chat (runner.go).
	linear := store.IsLinearConversation(sess.SourceKey)
	out := make([]*agentv1.Turn, 0, len(rows))
	for _, r := range rows {
		t := turnToProto(r)
		if linear {
			turnForReader(t, Login(ctx), Infra(ctx))
		}
		out = append(out, t)
	}
	return connect.NewResponse(&agentv1.ListTurnsResponse{Turns: out}), nil
}

// mayReadSession is the session half of the chat partition. The dev token sees every
// source. A signed-in user sees a session exactly when they may read the chat that holds it:
// their own web chat, or the mirror of a Slack thread, pull request or Linear agent session
// they took part in. A ticket the Linear poller saw, or a dev session, has no chat, so it
// stays the operator's.
func (s *AgentService) mayReadSession(ctx context.Context, sess store.Session) (bool, error) {
	if SeesAll(ctx) {
		return true, nil
	}
	login := Login(ctx)
	if login == "" || login == "unknown" {
		return false, nil
	}
	row, err := s.store.ChatBySourceKey(ctx, sess.SourceKey)
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return s.mayReadChat(ctx, row, login)
}

// DefaultUsageDays is the range GetUsage reads when the request names neither end.
const DefaultUsageDays = 30

// GetUsage reports what the conductor spent over a range: one row per day for a calendar,
// the groupings the usage screen breaks it down by, and the first page of rows.
func (s *AgentService) GetUsage(
	ctx context.Context, req *connect.Request[agentv1.GetUsageRequest],
) (*connect.Response[agentv1.GetUsageResponse], error) {
	from, to := usageRange(req.Msg.GetFrom(), req.Msg.GetTo())
	// An offset beyond the real ones on Earth would shift days by an arbitrary amount, so it
	// is refused rather than clamped: it can only be a bug in the caller.
	tz := int(req.Msg.GetTzOffsetMinutes())
	if tz < -12*60 || tz > 14*60 {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("get usage: tz_offset_minutes %d is not a real time zone offset", tz))
	}

	var compareFrom time.Time
	if ts := req.Msg.GetCompareFrom(); ts.IsValid() {
		compareFrom = ts.AsTime()
	}

	u, err := s.store.Usage(ctx, store.UsageQuery{
		From:            from,
		To:              to,
		CompareFrom:     compareFrom,
		TZOffsetMinutes: tz,
		Limit:           int(req.Msg.GetLimit()),
		Filter:          usageFilter(req.Msg.GetFilter()),
	})
	if err != nil {
		return nil, storeError(err)
	}
	titles := s.chatTitles(ctx)

	out := &agentv1.GetUsageResponse{
		Days:            make([]*agentv1.UsageDay, 0, len(u.Days)),
		Costs:           make([]*agentv1.TaskCost, 0, len(u.Costs)),
		Backends:        make([]*agentv1.UsageBackend, 0, len(u.Backends)),
		People:          make([]*agentv1.UsagePerson, 0, len(u.People)),
		Sources:         make([]*agentv1.UsageGroup, 0, len(u.Sources)),
		Credentials:     make([]*agentv1.UsageGroup, 0, len(u.Credentials)),
		Conversations:   make([]*agentv1.UsageGroup, 0, len(u.Conversations)),
		Routines:        make([]*agentv1.UsageGroup, 0, len(u.Routines)),
		Totals:          usageTotalsToProto(u.Totals),
		TotalCostUsd:    u.TotalCostUSD,
		TotalTurns:      int32(u.TotalTurns),
		TotalModelTurns: int32(u.TotalModelTurns),
		Unpriced:        int32(u.Unpriced),
	}
	for _, d := range u.Days {
		out.Days = append(out.Days, &agentv1.UsageDay{
			Date:       d.Date,
			CostUsd:    d.CostUSD,
			Turns:      int32(d.Turns),
			ModelTurns: int32(d.ModelTurns),
			Unpriced:   int32(d.Unpriced),
			Totals:     usageTotalsToProto(d.UsageTotals),
		})
	}
	for _, c := range u.Costs {
		out.Costs = append(out.Costs, turnCostToProto(c, titles))
	}
	for _, b := range u.Backends {
		out.Backends = append(out.Backends, &agentv1.UsageBackend{
			Provider:   b.Provider,
			Agent:      b.Agent,
			Model:      b.Model,
			Effort:     b.Effort,
			CostUsd:    b.CostUSD,
			Turns:      int32(b.Turns),
			ModelTurns: int32(b.ModelTurns),
			Unpriced:   int32(b.Unpriced),
			Totals:     usageTotalsToProto(b.UsageTotals),
		})
	}
	for _, p := range u.People {
		out.People = append(out.People, &agentv1.UsagePerson{
			StartedBy:  p.StartedBy,
			CostUsd:    p.CostUSD,
			Turns:      int32(p.Turns),
			ModelTurns: int32(p.ModelTurns),
			Unpriced:   int32(p.Unpriced),
			Totals:     usageTotalsToProto(p.UsageTotals),
		})
	}
	for _, g := range u.Sources {
		out.Sources = append(out.Sources, &agentv1.UsageGroup{
			Key: g.Origin, Label: g.Origin, Origin: g.Origin, Totals: usageTotalsToProto(g.UsageTotals),
		})
	}
	for _, g := range u.Credentials {
		out.Credentials = append(out.Credentials, &agentv1.UsageGroup{
			Key: g.Key(), Provider: g.Provider, AuthKind: g.AuthKind, Owner: g.Owner,
			Account: g.Account, Totals: usageTotalsToProto(g.UsageTotals),
		})
	}
	for _, g := range u.Conversations {
		out.Conversations = append(out.Conversations, &agentv1.UsageGroup{
			Key: g.SessionID, Label: titles.title(g.ChatID, g.ChatTitle), ChatId: g.ChatID,
			Origin: g.Origin, Totals: usageTotalsToProto(g.UsageTotals),
		})
	}
	for _, g := range u.Routines {
		out.Routines = append(out.Routines, &agentv1.UsageGroup{
			Key: g.RoutineID, Label: g.Name, Origin: "routine", Totals: usageTotalsToProto(g.UsageTotals),
		})
	}
	return connect.NewResponse(out), nil
}

// ListUsageRows pages through a range's units of spend, newest first.
func (s *AgentService) ListUsageRows(
	ctx context.Context, req *connect.Request[agentv1.ListUsageRowsRequest],
) (*connect.Response[agentv1.ListUsageRowsResponse], error) {
	from, to := usageRange(req.Msg.GetFrom(), req.Msg.GetTo())
	rows, next, err := s.store.UsageRows(ctx, store.UsageRowsQuery{
		From:   from,
		To:     to,
		Filter: usageFilter(req.Msg.GetFilter()),
		Cursor: req.Msg.GetCursor(),
		Limit:  int(req.Msg.GetLimit()),
	})
	if errors.Is(err, store.ErrBadCursor) {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("list usage rows: %w", err))
	}
	if err != nil {
		return nil, storeError(err)
	}
	titles := s.chatTitles(ctx)
	out := &agentv1.ListUsageRowsResponse{Rows: make([]*agentv1.TaskCost, 0, len(rows)), NextCursor: next}
	for _, r := range rows {
		out.Rows = append(out.Rows, turnCostToProto(r, titles))
	}
	return connect.NewResponse(out), nil
}

// usageRange is a usage request's window. Leaving either end unset is the last
// DefaultUsageDays days.
func usageRange(fromTS, toTS *timestamppb.Timestamp) (time.Time, time.Time) {
	to := time.Now().UTC()
	if toTS.IsValid() {
		to = toTS.AsTime()
	}
	from := to.AddDate(0, 0, -DefaultUsageDays)
	if fromTS.IsValid() {
		from = fromTS.AsTime()
	}
	return from, to
}

func usageFilter(f *agentv1.UsageFilter) store.UsageFilter {
	return store.UsageFilter{
		Origin:     f.GetOrigin(),
		StartedBy:  f.GetStartedBy(),
		Provider:   f.GetProvider(),
		Model:      f.GetModel(),
		AuthKind:   f.GetAuthKind(),
		Credential: f.GetCredential(),
		RoutineID:  f.GetRoutineId(),
		ChatID:     f.GetChatId(),
		Kind:       f.GetKind(),
	}
}

func usageTotalsToProto(t store.UsageTotals) *agentv1.UsageTotals {
	return &agentv1.UsageTotals{
		CostUsd:             t.CostUSD,
		SubscriptionCostUsd: t.SubscriptionCostUSD,
		Turns:               int32(t.Turns),
		ModelTurns:          int32(t.ModelTurns),
		Unpriced:            int32(t.Unpriced),
		InputTokens:         t.InputTokens,
		OutputTokens:        t.OutputTokens,
		ReasoningTokens:     t.ReasoningTokens,
		CacheReadTokens:     t.CacheReadTokens,
		CacheWriteTokens:    t.CacheWriteTokens,
	}
}

// usageTitles decides, once per request and per chat, whether the caller may read a chat's
// title. Usage is open to every member, and a private chat's title is the chat's, not the
// bill's: a chat the caller cannot read keeps its spend and its id and loses its name.
type usageTitles struct {
	s     *AgentService
	ctx   context.Context
	login string
	all   bool
	seen  map[string]bool
}

func (s *AgentService) chatTitles(ctx context.Context) *usageTitles {
	return &usageTitles{s: s, ctx: ctx, login: Login(ctx), all: SeesAll(ctx), seen: map[string]bool{}}
}

// title is the chat's title when the caller may read it, and "" when not.
func (t *usageTitles) title(chatID, title string) string {
	if chatID == "" || title == "" || t.all {
		return title
	}
	ok, cached := t.seen[chatID]
	if !cached {
		ok = t.mayRead(chatID)
		t.seen[chatID] = ok
	}
	if !ok {
		return ""
	}
	return title
}

func (t *usageTitles) mayRead(chatID string) bool {
	if t.login == "" || t.login == "unknown" {
		return false
	}
	c, err := t.s.store.GetChat(t.ctx, chatID)
	if err != nil {
		return false
	}
	ok, err := t.s.mayReadChat(t.ctx, c, t.login)
	return err == nil && ok
}

func turnCostToProto(c store.TurnCost, titles *usageTitles) *agentv1.TaskCost {
	out := &agentv1.TaskCost{
		TaskId:            c.TaskID,
		TurnId:            c.TurnID,
		SessionId:         c.SessionID,
		SourceKind:        c.SourceKind,
		SourceKey:         c.SourceKey,
		Playbook:          c.Playbook,
		Profile:           c.Profile,
		Status:            c.Status,
		StartedAt:         timestamppb.New(c.StartedAt),
		CostUsd:           c.CostUSD,
		Agent:             c.Backend.Agent,
		Model:             c.Backend.Model,
		Effort:            c.Backend.Effort,
		Provider:          c.Backend.Provider,
		StartedBy:         c.StartedBy,
		Kind:              c.Kind,
		AuthKind:          c.Credential.AuthKind,
		CredentialOwner:   c.Credential.Owner,
		CredentialAccount: c.Credential.Account,
		InputTokens:       c.Tokens.Input,
		OutputTokens:      c.Tokens.Output,
		ReasoningTokens:   c.Tokens.Reasoning,
		CacheReadTokens:   c.Tokens.CacheRead,
		CacheWriteTokens:  c.Tokens.CacheWrite,
		ChatId:            c.ChatID,
		RoutineId:         c.RoutineID,
		RoutineName:       c.RoutineName,
		Origin:            c.Origin,
	}
	if titles != nil {
		out.ChatTitle = titles.title(c.ChatID, c.ChatTitle)
	}
	if c.FinishedAt != nil {
		out.FinishedAt = timestamppb.New(*c.FinishedAt)
	}
	if c.NumTurns != nil {
		n := int32(*c.NumTurns)
		out.NumTurns = &n
	}
	return out
}

func sessionToProto(s store.Session, names map[string]string) *agentv1.Session {
	out := &agentv1.Session{
		Id:         s.ID,
		SourceKind: s.SourceKind,
		SourceKey:  s.SourceKey,
		Profile:    s.Profile,
		Playbook:   s.Playbook,
		CreatedAt:  timestamppb.New(s.CreatedAt),
	}
	if s.LastTurnAt != nil {
		out.LastTurnAt = timestamppb.New(*s.LastTurnAt)
	}
	if id, ok := store.SlackChannelID(s.SourceKey); ok && names != nil {
		out.SourceLabel = names[id]
	}
	out.ChatId = s.Sharing.ChatID
	out.MyRole = s.Sharing.MyRole
	out.AccessReason = s.Sharing.AccessReason
	out.SharedBy = s.Sharing.SharedBy
	out.UnreadCount = s.Sharing.UnreadCount
	return out
}

func (s *AgentService) slackNames(ctx context.Context) map[string]string {
	if s.store == nil {
		return nil
	}
	rows, err := s.store.ListSlackChannels(ctx)
	if err != nil {
		return nil
	}
	out := make(map[string]string, len(rows))
	for _, r := range rows {
		if r.Name != "" {
			out[r.ID] = r.Name
		}
	}
	return out
}

func turnToProto(t store.Turn) *agentv1.Turn {
	out := &agentv1.Turn{
		Id:         t.ID,
		SessionId:  t.SessionID,
		TaskId:     t.TaskID,
		TriggerRef: t.TriggerRef,
		Status:     t.Status,
		StartedAt:  timestamppb.New(t.StartedAt),
		FinalText:  t.FinalText,
		StartedBy:  t.StartedBy,
	}
	if t.FinishedAt != nil {
		out.FinishedAt = timestamppb.New(*t.FinishedAt)
	}
	if t.NumTurns != nil {
		n := int32(*t.NumTurns)
		out.NumTurns = &n
	}
	if t.CostUSD != nil {
		out.CostUsd = t.CostUSD
	}
	return out
}

// storeError maps the store's sentinels onto Connect codes.
func storeError(err error) error {
	if errors.Is(err, store.ErrNotFound) {
		return connect.NewError(connect.CodeNotFound, err)
	}
	// Phase 5: a viewer writing is refused as such — they can see the chat, so pretending it
	// is not there would be a lie — and a share with somebody who never signed in, or with a
	// role the schema does not have, is the caller's to fix.
	switch {
	case errors.Is(err, chat.ErrViewOnly):
		return connect.NewError(connect.CodePermissionDenied, err)
	case errors.Is(err, store.ErrNoSuchMember):
		return connect.NewError(connect.CodeFailedPrecondition, err)
	case errors.Is(err, store.ErrInvalidAccess), errors.Is(err, store.ErrInvalidSection),
		errors.Is(err, store.ErrBadLinearCursor), errors.Is(err, store.ErrInvalidIdentityPolicy),
		errors.Is(err, store.ErrInvalidReminder):
		return connect.NewError(connect.CodeInvalidArgument, err)
	}
	return connect.NewError(connect.CodeInternal, fmt.Errorf("agent store: %w", err))
}
