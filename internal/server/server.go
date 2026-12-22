// Package server wires the control plane together: store, transport, Connect handlers, the
// scheduler and the log fan-out, behind one HTTP server.
package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"time"

	"connectrpc.com/connect"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/podium-ade/podium/internal/proto/podium/agent/v1/agentv1connect"
	"github.com/podium-ade/podium/internal/proto/podium/v1/podiumv1connect"
	"github.com/podium-ade/podium/internal/sandbox"
	"github.com/podium-ade/podium/internal/server/api"
	"github.com/podium-ade/podium/internal/server/artifacts"
	"github.com/podium-ade/podium/internal/server/auth"
	"github.com/podium-ade/podium/internal/server/desktop"
	"github.com/podium-ade/podium/internal/server/logs"
	"github.com/podium-ade/podium/internal/server/nodes"
	"github.com/podium-ade/podium/internal/server/sandboxes"
	"github.com/podium-ade/podium/internal/server/sandboxsnaps"
	"github.com/podium-ade/podium/internal/server/scheduler"
	"github.com/podium-ade/podium/internal/server/secrets"
	"github.com/podium-ade/podium/internal/server/snapshots"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
	"github.com/podium-ade/podium/internal/transport/local"
	"github.com/podium-ade/podium/internal/transport/tailnet"
)

// ShutdownTimeout is how long Run gives in-flight work to finish after a signal.
const ShutdownTimeout = 10 * time.Second

// ReadHeaderTimeout bounds how long a connection may take to send its request headers, so a
// client that opens a socket and says nothing cannot hold a goroutine forever.
//
// It is exported because it is not only an HTTP/1 concern. Go 1.26 armed this deadline on
// the raw connection and left it armed when the connection turned out to be cleartext
// HTTP/2, which severed every node stream after exactly this long; see the note on the go
// directive in go.mod. A test asserts that a stream outlives it, and derives the wait from
// this constant rather than repeating the number.
const ReadHeaderTimeout = 10 * time.Second

// compressMinBytes is the payload size below which Connect does not bother compressing.
const compressMinBytes = 1024

// Server is a configured, not-yet-listening control plane.
type Server struct {
	cfg       Config
	logger    *slog.Logger
	store     *store.Store
	transport transport.Listener
	nodes     *nodes.Service
	logs      *logs.Service
	secrets   *secrets.Service
	artifacts *artifacts.Service
	snapshots *snapshots.Service
	// sandboxSnaps is the workspaces sandbox providers keep as images of their own.
	sandboxSnaps *sandboxsnaps.Service
	scheduler    *scheduler.Service
	// sandboxes runs every configured cloud sandbox provider. See internal/server/sandboxes.
	sandboxes *sandboxes.Manager
	http      *http.Server

	ln         net.Listener
	baseCancel context.CancelFunc
	serveErr   chan error
}

// New opens the store, migrates it, and builds every handler. It does not bind a socket; call
// Start or Run for that.
func New(ctx context.Context, cfg Config, logger *slog.Logger) (*Server, error) {
	if logger == nil {
		logger = slog.Default()
	}
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("server config: %w", err)
	}

	masterKey, err := loadMasterKey(cfg, logger)
	if err != nil {
		return nil, err
	}

	st, err := store.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if err := st.Migrate(ctx); err != nil {
		st.Close()
		return nil, err
	}

	listener, err := newListener(cfg, st, logger)
	if err != nil {
		st.Close()
		return nil, err
	}
	listener = auth.Wrap(listener, st)
	if cfg.GoogleEnabled() {
		logger.Info("google workspace sign-in enabled")
	}

	timing := scheduler.TimingFromEnv()
	logSvc := logs.New(st, logger)
	nodeSvc := nodes.NewService(st, logSvc, logger)
	nodeSvc.SetAllowUntaggedNodes(cfg.TSAllowUntaggedNodes)
	// Which server this is among those sharing the database: what a node's session is
	// recorded under, and what lets another server relay a command to it.
	nodeSvc.SetServerID(cfg.ServerID())
	nodeSvc.SetWatchdog(nodes.Watchdog{
		Interval:         timing.Watchdog,
		UnreachableAfter: timing.UnreachableAfter,
		OfflineAfter:     timing.OfflineAfter,
	})
	logSvc.SetSlots(nodeSvc.Registry())
	secretSvc := secrets.New(st, masterKey, logger)
	nodeSvc.SetSandboxResolver(func(ctx context.Context, nodeID, provider string) (map[string]string, []byte, bool, error) {
		cfg, found, err := secretSvc.ResolveSandboxProvider(ctx, nodeID, provider)
		// The pool settings configure the server's runner for the provider, not the provider:
		// they never reach its constructor.
		settings := make(map[string]string, len(cfg.Settings))
		for k, v := range cfg.Settings {
			if k != sandboxes.SettingPoolSize && k != sandboxes.SettingPoolImage {
				settings[k] = v
			}
		}
		return settings, cfg.Secret, found, err
	})
	artifactSvc, err := newArtifacts(ctx, cfg, st, logger)
	if err != nil {
		st.Close()
		return nil, err
	}
	nodeSvc.SetArtifacts(artifactSvc)
	snapSvc, err := newSnapshots(ctx, cfg, st, logger)
	if err != nil {
		st.Close()
		return nil, err
	}
	nodeSvc.SetSnapshots(snapSvc)
	sandboxSnapSvc := sandboxsnaps.New(st, snapshotProviders{store: st, secrets: secretSvc}, logger.With("component", "sandbox-snapshots"))
	nodeSvc.SetSandboxSnapshots(sandboxSnapSvc)
	logSvc.SetArchive(artifactSvc, cfg.Rollup)
	warnAboutPlaintextTransport(ctx, cfg, st, logger)
	if timing != scheduler.DefaultTiming() {
		logger.Warn("scheduler timers are shrunk for testing; this is not a production configuration",
			"env", scheduler.FastTimersEnv, "tick", timing.Tick, "offline_after", timing.OfflineAfter)
	}
	sched := scheduler.New(st, nodeSvc, secretSvc, timing, logger)
	// The scheduler owns the attempt budget, so it is what decides between another attempt
	// and a terminal status when a node reports an error that ended a run.
	logSvc.SetRetries(sched)
	s := &Server{
		cfg:          cfg,
		logger:       logger,
		store:        st,
		transport:    listener,
		nodes:        nodeSvc,
		logs:         logSvc,
		secrets:      secretSvc,
		artifacts:    artifactSvc,
		snapshots:    snapSvc,
		sandboxSnaps: sandboxSnapSvc,
		scheduler:    sched,
		serveErr:     make(chan error, 1),
	}
	// Cloud sandboxes are the server's to run: one runner per provider configured on the
	// Sandboxes screen, talking to this server's own node service in memory.
	nodeMux := http.NewServeMux()
	nodeMux.Handle(podiumv1connect.NewNodeServiceHandler(nodeSvc))
	s.sandboxes = sandboxes.New(sandboxes.Options{
		Store: st, NodeService: nodeMux, ServerID: cfg.ServerID(),
		Dir: cfg.SandboxStateDir(), Logger: logger.With("component", "sandboxes"),
	})
	s.http = &http.Server{
		Handler:           s.mux(),
		Protocols:         plaintextHTTP2(),
		ReadHeaderTimeout: ReadHeaderTimeout,
	}
	return s, nil
}

// newListener builds the transport named by PODIUM_TRANSPORT. The local transport keeps its
// loopback-only guard: the tailnet transports are additions beside it, not a loosening of it,
// and the one waiver is an environment variable an operator has to set on purpose.
func newListener(cfg Config, st *store.Store, logger *slog.Logger) (transport.Listener, error) {
	identity := tailnet.IdentityOptions{NodeTag: cfg.TSRequiredNodeTag}
	if cfg.Transport == TransportLocal && cfg.LocalAllowUnsafeListen {
		logger.Warn(local.UnsafeListenVar+" is on: the local transport may bind an address that is "+
			"not loopback, and one static bearer token is the only thing guarding the whole API "+
			"on it. Inside a container the published port is the boundary; on a host this is the "+
			"host-network deployment, and the boundary is whatever already routes to this machine "+
			"(a WireGuard interface, a corporate VPN, a LAN you trust). Do not bind a public address.",
			"listen", cfg.LocalListen)
	}
	if cfg.TSAllowUntaggedNodes {
		logger.Warn("PODIUM_TS_ALLOW_UNTAGGED_NODES is on: any untagged tailnet device may " +
			"enroll as a node with a valid enrollment token. The ACL tag is the network-level " +
			"proof that a caller is an authorised worker; without it only the token stands " +
			"between the tailnet and a running container. Tag your workers " + tailnet.DefaultNodeTag +
			" and turn this off.")
	}
	switch cfg.Transport {
	case TransportTailnet:
		return tailnet.New(tailnet.Options{
			Hostname: cfg.TSHostname,
			StateDir: cfg.TSStateDir,
			AuthKey:  cfg.TSAuthKey,
			Identity: identity,
			Users:    userStore{st},
			Logger:   logger,
		})
	case TransportHost:
		return tailnet.NewHost(tailnet.HostOptions{
			Identity: identity,
			Users:    userStore{st},
			Logger:   logger,
		})
	default:
		return local.New(local.Options{
			Listen:           cfg.LocalListen,
			Token:            cfg.LocalToken,
			AgentToken:       cfg.AgentAPIToken,
			AllowNonLoopback: cfg.LocalAllowUnsafeListen,
		})
	}
}

// userStore adapts the store to the one method the tailnet transport needs. The transport does
// not care what a user row looks like, only that a login has been recorded.
type userStore struct{ st *store.Store }

func (u userStore) UpsertUser(ctx context.Context, login, displayName string) error {
	_, err := u.st.UpsertUser(ctx, login, displayName)
	return err
}

// newArtifacts builds the object-store service. An unconfigured endpoint is a supported
// deployment — a task does not need artifacts to run — and so is an endpoint that is down
// at start: the bucket probe is best effort and /readyz is what reports the truth. Refusing
// to start would make S3 a dependency of running any task at all, which is exactly the
// coupling step 10 exists to avoid.
func newArtifacts(ctx context.Context, cfg Config, st *store.Store, logger *slog.Logger) (*artifacts.Service, error) {
	if !cfg.S3.Enabled() {
		logger.Info("artifacts are off: PODIUM_S3_ENDPOINT is not set")
		return artifacts.New(st, nil, logger), nil
	}
	s3, err := artifacts.NewS3(cfg.S3)
	if err != nil {
		return nil, err
	}
	svc := artifacts.New(st, s3, logger)
	probeCtx, cancel := context.WithTimeout(ctx, artifactProbeTimeout)
	defer cancel()
	if err := svc.EnsureBucket(probeCtx); err != nil {
		logger.WarnContext(ctx, "the object store is not reachable; artifacts and log roll-up will fail "+
			"until it is. Tasks are unaffected: /readyz reports 503 and uploads emit a retryable error.",
			"endpoint", cfg.S3.Endpoint, "bucket", cfg.S3.Bucket, "error", err)
	} else {
		logger.Info("artifacts enabled", "endpoint", cfg.S3.Endpoint, "bucket", cfg.S3.Bucket)
	}
	return svc, nil
}

// artifactProbeTimeout bounds the start-up and readiness probes of the object store.
const artifactProbeTimeout = 5 * time.Second

// newSnapshots opens the workspace-snapshot half of the same bucket artifacts use. A
// control plane with no PODIUM_S3_ENDPOINT still serves tasks; snapshot and restore are
// refused and the node keeps today's ephemeral workspace.
func newSnapshots(ctx context.Context, cfg Config, st *store.Store, logger *slog.Logger) (*snapshots.Service, error) {
	if !cfg.S3.Enabled() {
		logger.Info("workspace snapshots are off: PODIUM_S3_ENDPOINT is not set")
		return snapshots.New(st, nil, logger), nil
	}
	s3, err := artifacts.NewS3(cfg.S3)
	if err != nil {
		return nil, err
	}
	svc := snapshots.New(st, s3, logger)
	probeCtx, cancel := context.WithTimeout(ctx, artifactProbeTimeout)
	defer cancel()
	if err := s3.EnsureBucket(probeCtx); err != nil {
		logger.WarnContext(ctx, "the object store is not reachable; workspace snapshots will fail until it is",
			"endpoint", cfg.S3.Endpoint, "bucket", cfg.S3.Bucket, "error", err)
	} else {
		logger.Info("workspace snapshots enabled", "endpoint", cfg.S3.Endpoint, "bucket", cfg.S3.Bucket)
	}
	return svc, nil
}

// loadMasterKey resolves PODIUM_MASTER_KEY_FILE, then PODIUM_MASTER_KEY. Returning (nil,
// nil) is legitimate and means secrets are disabled: this is still a task runner without
// them, and demanding a key from every deployment that never uses one is a worse default
// than saying so at the first SetSecret.
func loadMasterKey(cfg Config, logger *slog.Logger) (*secrets.Key, error) {
	if cfg.MasterKeyFile != "" {
		key, err := secrets.LoadKeyFile(cfg.MasterKeyFile)
		if err != nil {
			return nil, err
		}
		logger.Info("secrets enabled", "key_id", key.ID(), "source", "PODIUM_MASTER_KEY_FILE")
		return key, nil
	}
	if cfg.MasterKey != "" {
		key, err := secrets.ParseKey([]byte(cfg.MasterKey))
		if err != nil {
			return nil, fmt.Errorf("PODIUM_MASTER_KEY: %w", err)
		}
		logger.Warn("PODIUM_MASTER_KEY holds the master key in an environment variable, where " +
			"every process that can read /proc, every `docker inspect` and every crash dump can see it. " +
			"It decrypts every secret this server holds. Use PODIUM_MASTER_KEY_FILE with a 0600 file " +
			"outside development.")
		logger.Info("secrets enabled", "key_id", key.ID(), "source", "PODIUM_MASTER_KEY")
		return key, nil
	}
	return nil, nil
}

// warnAboutPlaintextTransport says out loud what the local transport costs once real secrets
// exist. Assign carries resolved secret values in the clear and relies on the transport to
// protect them: the tailnet transport is WireGuard, but the local transport is plain HTTP.
// It is bound to loopback for exactly this reason, and that is a property worth stating
// rather than assuming. It never blocks startup.
func warnAboutPlaintextTransport(ctx context.Context, cfg Config, st *store.Store, logger *slog.Logger) {
	if cfg.Transport != TransportLocal {
		return
	}
	rows, err := st.ListSecrets(ctx)
	if err != nil || len(rows) == 0 {
		return
	}
	logger.WarnContext(ctx, "PODIUM_TRANSPORT=local serves plain HTTP, and an assignment carries "+
		"resolved secret values in the clear. Anything that can read the loopback socket — another "+
		"process on this machine, a packet capture, a proxy — sees them. This is why the dev "+
		"transport refuses to bind anything but loopback. Use PODIUM_TRANSPORT=tailnet, whose "+
		"WireGuard tunnel is what actually protects them, for anything beyond development.",
		"secrets", len(rows), "listen", cfg.LocalListen)
}

// readyProber is the optional half of a transport that has something of its own to report on
// /readyz — for the tailnet transports, whether the device is still up and when its key expires.
type readyProber interface {
	Ready(ctx context.Context) (string, error)
}

// baseURLer is the optional half of a transport that knows the URL clients should dial. Only the
// tailnet transports do: they learn their MagicDNS name from the control plane.
type baseURLer interface {
	BaseURL() string
}

// plaintextHTTP2 keeps HTTP/1.1 for unary Connect calls and curl, and adds cleartext HTTP/2 so
// the node's bidirectional stream works without TLS. It replaces x/net's deprecated h2c wrapper.
func plaintextHTTP2() *http.Protocols {
	p := new(http.Protocols)
	p.SetHTTP1(true)
	p.SetUnencryptedHTTP2(true)
	return p
}

// mux routes the Connect services behind the identity middleware and leaves the operational
// endpoints open: a probe that needs a token is a probe that reports the wrong thing.
func (s *Server) mux() http.Handler {
	opts := []connect.HandlerOption{connect.WithCompressMinBytes(compressMinBytes)}

	rpc := http.NewServeMux()
	// Every service registered here is also mounted on root below, from this list, behind
	// the identity middleware. Two lists written by hand drifted once: AuditService was
	// registered and never mounted, so the conductor's audit rows fell through to the UI
	// handler and were refused with a 405.
	var services []string
	handle := func(path string, h http.Handler) {
		rpc.Handle(path, h)
		services = append(services, path)
	}
	gate := api.NewPlaybookGate(s.store, s.cfg.GoogleEnabled())
	tasks := api.NewTaskService(s.store, s.logs, s.nodes, s.secrets, s.logger)
	tasks.SetMaxPreviewTTL(s.cfg.PreviewMaxTTL)
	tasks.SetPlaybookGate(gate)
	desktops := s.desktops()
	if desktops != nil {
		tasks.SetDesktops(desktops)
	}
	handle(podiumv1connect.NewTaskServiceHandler(tasks, opts...))
	handle(podiumv1connect.NewNodeServiceHandler(s.nodes, opts...))
	handle(podiumv1connect.NewNodeAdminServiceHandler(
		api.NewNodeAdminService(s.store, s.nodes.Registry(), s.nodes, s.logger), opts...))
	handle(podiumv1connect.NewIdentityServiceHandler(
		api.NewIdentityService(s.store, s.cfg.AgentEnabled(), s.cfg.GoogleEnabled()), opts...))
	users := api.NewUserService(s.store, s.logger)
	users.SetPlaybookGate(gate)
	handle(podiumv1connect.NewUserServiceHandler(users, opts...))
	handle(podiumv1connect.NewSecretServiceHandler(
		api.NewSecretService(s.secrets, s.store, s.logger), opts...))
	handle(podiumv1connect.NewAuditServiceHandler(
		api.NewAuditService(s.store, s.logger), opts...))
	handle(podiumv1connect.NewRegistryServiceHandler(
		api.NewRegistryService(s.secrets, s.logger), opts...))
	handle(podiumv1connect.NewSandboxProviderServiceHandler(
		api.NewSandboxProviderService(s.secrets, sandboxPusher{s.nodes, s.sandboxes}, s.logger), opts...))
	artifactService := api.NewArtifactService(s.artifacts, s.logger)
	artifactService.SetPlaybookGate(gate)
	handle(podiumv1connect.NewArtifactServiceHandler(
		artifactService, opts...))
	handle(podiumv1connect.NewSnapshotServiceHandler(
		api.NewSnapshotService(s.snapshots, s.sandboxSnaps, s.logger), opts...))
	handle(podiumv1connect.NewOrganizationServiceHandler(
		api.NewOrganizationService(s.store, s.logger), opts...))

	metrics := prometheus.NewRegistry()
	metrics.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))

	root := http.NewServeMux()
	root.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writePlain(w, http.StatusOK, "ok")
	})
	root.HandleFunc("/readyz", s.readyz)
	root.Handle("/metrics", promhttp.HandlerFor(metrics, promhttp.HandlerOpts{}))

	// Google Workspace sign-in. Status is public so the UI can decide between the token
	// prompt and the Google button without weakening WhoAmI. The start/callback routes
	// 404 when OAuth is not configured.
	auth.NewHandler(&auth.Flow{
		Google: auth.Google{
			ClientID:     s.cfg.GoogleClientID,
			ClientSecret: s.cfg.GoogleClientSecret,
			PublicURL:    s.cfg.PublicURL,
		},
		Store: s.store,
	}, s.logger).Register(root)

	// Every Connect procedure lives under /<fully-qualified service>/, so the identity
	// middleware is mounted on each of those prefixes rather than on "/". That leaves "/" for the
	// embedded UI, whose assets are not secrets: a browser has no bearer token when it loads
	// index.html, and the bundle asks the operator for one before it calls anything.
	withAuth := func(h http.Handler) http.Handler {
		return transport.WithIdentity(s.transport, auth.RestrictUnclaimed(s.store, s.cfg.GoogleEnabled(),
			auth.RestrictRBAC(s.store, s.cfg.GoogleEnabled(), h)))
	}
	authenticated := withAuth(rpc)
	for _, path := range services {
		root.Handle(path, authenticated)
	}
	// The conductor's service is mounted only when there is a conductor. With the URL
	// unset the prefix falls through to the SPA handler below, so a browser that asks for
	// it gets index.html rather than a 404 — and the UI has already hidden the Agent screen
	// because WhoAmI said agent_enabled is false. readyz deliberately does not probe the
	// conductor: a control plane whose agent is down is still a working task runner, and
	// readyz is what a load balancer and the compose healthcheck gate on.
	if s.cfg.AgentEnabled() {
		agent, err := api.NewAgentProxy(s.cfg.AgentURL, s.cfg.AgentToken, s.logger, s.agentCaller)
		if err != nil {
			// Validate has already parsed the URL, so this cannot fire in a started
			// server; refusing to serve the prefix beats serving it wrongly.
			s.logger.Error("the agent proxy could not be built; the agent API is not mounted", "error", err)
		} else {
			root.Handle("/"+agentv1connect.AgentServiceName+"/", withAuth(agent))
		}
		// The turn surface, for tasks in cloud sandboxes: not behind withAuth, because a
		// task holds no sign-in of this server's — its turn credential is checked by the
		// conductor, and the proxy adds no credential of its own.
		surface, err := api.NewTurnSurfaceProxy(s.cfg.AgentURL, s.logger)
		if err != nil {
			s.logger.Error("the turn surface proxy could not be built; sandboxes cannot reach the conductor through this server", "error", err)
		} else {
			root.Handle(api.TurnSurfacePrefix+"/", surface)
		}
	}
	// The artifact proxy is a plain HTTP route rather than a Connect procedure because a
	// 512 MB artifact has to stream. It sits behind the same identity middleware.
	root.Handle(api.ArtifactDownloadPrefix,
		withAuth(api.NewArtifactDownloadHandler(s.artifacts, s.logger, gate)))
	frameSrc := ""
	if desktops != nil {
		frameSrc = desktops.Origin()
	}
	root.Handle("/", api.NewUIHandler(s.logger, frameSrc, s.deploymentName))
	if desktops == nil {
		return root
	}
	// The desktop origin is this same listener, told apart by Host. Nothing else is served
	// there — not the UI, not the API — and the desktop is served nowhere else.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if desktops.Handles(r) {
			desktops.ServeHTTP(w, r)
			return
		}
		root.ServeHTTP(w, r)
	})
}

// desktops is the desktop origin's service, or nil when PODIUM_DESKTOP_URL is unset.
func (s *Server) desktops() *desktop.Service {
	if !s.cfg.DesktopEnabled() {
		return nil
	}
	base, err := url.Parse(s.cfg.DesktopURL)
	if err != nil {
		s.logger.Error("desktops off: PODIUM_DESKTOP_URL", "error", err)
		return nil
	}
	svc, err := desktop.New(base, s.cfg.PublicURL, newDesktopUpstreams(s.store, s.secrets), s.logger.With("component", "desktop"))
	if err != nil {
		s.logger.Error("desktops off", "error", err)
		return nil
	}
	s.logger.Info("desktops streamed", "origin", svc.Origin())
	return svc
}

// agentCaller is what a signed-in person may do, for the conductor: whether they are a
// built-in admin or owner, and what their roles allow. The dev token is handled by the
// proxy itself. A missing user and a lookup error are nobody: the conductor's
// organization-wide settings stay closed when the server cannot prove the caller may
// change them.
func (s *Server) agentCaller(ctx context.Context) api.AgentCaller {
	id, ok := transport.From(ctx)
	if !ok || id.Kind != transport.KindUser || id.Login == "" {
		return api.AgentCaller{}
	}
	caller, err := s.store.UserAccess(ctx, id.Login)
	if err != nil {
		s.logger.WarnContext(ctx, "reading what a person may do failed", "login", id.Login, "error", err)
		return api.AgentCaller{}
	}
	return api.AgentCaller{Infra: caller.IsAdmin(), Permissions: caller.Permissions}
}

// readyz reports whether the dependencies this process cannot work without are reachable.
// deploymentName is what this deployment is called, for the page's title before sign-in.
// Empty when never set, or when the database cannot say right now: the page then keeps
// the name it was built with, which beats failing to load.
func (s *Server) deploymentName(r *http.Request) string {
	if s.store == nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	org, err := s.store.GetOrganization(ctx)
	if err != nil {
		return ""
	}
	return org.DeploymentName
}

func (s *Server) readyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := s.store.Ping(ctx); err != nil {
		s.logger.WarnContext(ctx, "readyz: postgres unreachable", "error", err)
		writePlain(w, http.StatusServiceUnavailable, "postgres unreachable")
		return
	}
	if err := s.artifacts.Ready(ctx); err != nil {
		// Artifacts being down does not stop a task from running; it stops files from
		// being kept. Saying so on /readyz is the point — a load balancer that drains this
		// process would be the wrong reaction, and an operator who never hears about it is
		// the worse one.
		s.logger.WarnContext(ctx, "readyz: object store unreachable", "error", err)
		writePlain(w, http.StatusServiceUnavailable, "object store unreachable: "+err.Error())
		return
	}
	detail := "ok"
	if p, ok := unwrapTransport(s.transport).(readyProber); ok {
		d, err := p.Ready(ctx)
		if err != nil {
			s.logger.WarnContext(ctx, "readyz: transport not ready", "error", err)
			writePlain(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		detail = "ok, " + d
	}
	writePlain(w, http.StatusOK, detail)
}

func writePlain(w http.ResponseWriter, code int, body string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(body + "\n"))
}

// Start binds the socket and starts serving, the scheduler and the log fan-out. It returns as
// soon as the listener is up.
func (s *Server) Start(ctx context.Context) error {
	ln, err := s.transport.Listen(ctx)
	if err != nil {
		return err
	}
	s.ln = ln

	baseCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	s.baseCancel = cancel
	s.http.BaseContext = func(net.Listener) context.Context { return baseCtx }

	go func() {
		if err := s.logs.Run(baseCtx); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "task event fan-out stopped", "error", err)
		}
	}()
	go func() {
		if err := s.scheduler.Run(baseCtx); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "scheduler stopped", "error", err)
		}
	}()
	go func() {
		if err := s.nodes.RunWatchdog(baseCtx); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "node health watchdog stopped", "error", err)
		}
	}()
	if !s.cfg.NoSandboxRunners {
		go func() {
			if err := s.sandboxes.Run(baseCtx); err != nil && baseCtx.Err() == nil {
				s.logger.ErrorContext(baseCtx, "running cloud sandbox providers stopped", "error", err)
			}
		}()
	}
	go func() {
		if err := s.nodes.RunRelay(baseCtx); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "relaying node commands between servers stopped", "error", err)
		}
	}()
	// One server rolls logs up and prunes snapshots, whichever holds the lock: two would race
	// on the same rows and objects.
	go func() {
		if err := s.store.RunAsLeader(baseCtx, "podium.log_rollup", s.logs.RunRollUp); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "log roll-up stopped", "error", err)
		}
	}()
	go func() {
		if err := s.store.RunAsLeader(baseCtx, "podium.sandbox_snapshot_retention", s.sandboxSnaps.Run); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "sandbox snapshot retention stopped", "error", err)
		}
	}()
	go func() {
		if err := s.store.RunAsLeader(baseCtx, "podium.snapshot_retention", s.snapshots.Run); err != nil && baseCtx.Err() == nil {
			s.logger.ErrorContext(baseCtx, "workspace snapshot retention stopped", "error", err)
		}
	}()
	go func() {
		err := s.http.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		s.serveErr <- err
	}()

	s.logger.InfoContext(ctx, "podium-server listening",
		"addr", ln.Addr().String(), "transport", s.cfg.Transport, "url", s.URL())
	return nil
}

// Addr is the bound address, valid once Start has returned.
func (s *Server) Addr() string {
	if s.ln == nil {
		return s.cfg.LocalListen
	}
	return s.ln.Addr().String()
}

// URL is the base URL a Connect client should dial. Under the tailnet transports that is the
// MagicDNS name the certificate is issued for, not the address the socket is bound to.
func (s *Server) URL() string {
	if b, ok := unwrapTransport(s.transport).(baseURLer); ok {
		if url := b.BaseURL(); url != "" {
			return url
		}
	}
	return "http://" + s.Addr()
}

// unwrapTransport walks auth.Layer wrappers so optional transport interfaces (Ready, BaseURL,
// Close) still resolve to the tailnet or local listener underneath.
func unwrapTransport(l transport.Listener) transport.Listener {
	for range 4 {
		u, ok := l.(interface{ Inner() transport.Listener })
		if !ok || u.Inner() == nil {
			return l
		}
		l = u.Inner()
	}
	return l
}

// Shutdown stops accepting, closes every node stream so the nodes reconnect elsewhere, and
// waits for in-flight requests until ctx expires. Streams still open at the deadline are cut.
func (s *Server) Shutdown(ctx context.Context) error {
	s.nodes.Registry().CloseAll()
	err := s.http.Shutdown(ctx)
	if s.baseCancel != nil {
		s.baseCancel()
	}
	if err != nil {
		_ = s.http.Close()
	}
	<-s.serveErr
	return err
}

// Close releases the store and leaves the tailnet. Call it after Shutdown.
func (s *Server) Close() {
	if c, ok := unwrapTransport(s.transport).(io.Closer); ok {
		if err := c.Close(); err != nil {
			s.logger.Warn("closing the transport failed", "error", err)
		}
	}
	s.store.Close()
}

// Run serves until ctx is cancelled, then shuts down within ShutdownTimeout.
func (s *Server) Run(ctx context.Context) error {
	if err := s.Start(ctx); err != nil {
		return err
	}
	select {
	case err := <-s.serveErr:
		s.serveErr <- err
		return err
	case <-ctx.Done():
	}
	s.logger.Info("podium-server shutting down", "timeout", ShutdownTimeout)

	shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), ShutdownTimeout)
	defer cancel()
	return s.Shutdown(shutdownCtx)
}

// snapshotProviders is how the sandbox snapshot sweep reaches the providers that keep
// workspaces as images: from the configuration an admin saved, the same the runners use.
type snapshotProviders struct {
	store   *store.Store
	secrets *secrets.Service
}

// Snapshotters implements sandboxsnaps.Providers.
func (p snapshotProviders) Snapshotters(ctx context.Context) ([]string, error) {
	rows, err := p.store.ListSandboxProviders(ctx)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, r := range rows {
		if sandbox.IsSnapshotter(r.Name) {
			out = append(out, r.Name)
		}
	}
	return out, nil
}

// Deleter implements sandboxsnaps.Providers with a provider of its own, built for the call.
func (p snapshotProviders) Deleter(ctx context.Context, provider string) (sandboxsnaps.Deleter, error) {
	built, err := buildSandboxProvider(ctx, p.secrets, provider)
	if err != nil {
		return nil, err
	}
	d, ok := built.(sandboxsnaps.Deleter)
	if !ok {
		return nil, fmt.Errorf("sandbox provider %s keeps no snapshots of its own", provider)
	}
	return d, nil
}

// buildSandboxProvider is a provider of the server's own, from the configuration the Sandboxes
// screen saved, for a call that is not running a task: deleting a snapshot, reaching a desktop.
// The pool and template settings are for making sandboxes, which these calls never do.
func buildSandboxProvider(ctx context.Context, sec *secrets.Service, provider string) (sandbox.Provider, error) {
	cfg, found, err := sec.ResolveSandboxProvider(ctx, "server", provider)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fmt.Errorf("sandbox provider %s is not configured", provider)
	}
	settings := make(map[string]string, len(cfg.Settings))
	for k, v := range cfg.Settings {
		if k != sandboxes.SettingPoolSize && k != sandboxes.SettingPoolImage && k != "template" {
			settings[k] = v
		}
	}
	built, err := sandbox.New(provider, sandbox.ConfigOf(settings, cfg.Secret))
	clear(cfg.Secret)
	return built, err
}

// sandboxPusher is what a provider's change reaches: the nodes that run it, and the server's
// own runner for it, which starts, restarts or stops at once.
type sandboxPusher struct {
	*nodes.Service
	runners *sandboxes.Manager
}

func (p sandboxPusher) PushSandboxConfig(ctx context.Context, provider string) {
	p.Service.PushSandboxConfig(ctx, provider)
	p.runners.Wake()
}
