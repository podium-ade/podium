package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"connectrpc.com/connect"

	"github.com/podium-ade/podium/internal/agent/store"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
)

// The memory container runs a supervisor (deploy/memory-supervisor.py) that starts and stops
// the memory engine as its own child process. It polls this conductor: each poll says what the
// engine is doing and is answered with whether it should be running, which is the switch on the
// Memory page. So the page can start the engine with nothing here holding a Docker socket.

// MemoryEnginePath is where the supervisor polls. It is under MemoryLLMPath because the
// supervisor holds that route's address and bearer already, and no others.
const MemoryEnginePath = MemoryLLMPath + "engine"

const (
	memoryEngineSettingKey = "memory.engine"
	// memoryReportKey is the supervisor's last report. It is in the database because the
	// supervisor polls one conductor and every conductor on the database has to know.
	memoryReportKey = "memory.engine_report"
)

const (
	// memoryEngineStale is how long after its last recorded poll a supervisor counts as gone.
	// It polls every two seconds.
	memoryEngineStale = 15 * time.Second
	// memoryReportEvery is how often an unchanged report is written again.
	memoryReportEvery = 5 * time.Second
)

// What the engine is doing. The first four are the supervisor's words; silent is this side's.
const (
	engineOff      = "off"
	engineStarting = "starting"
	engineRunning  = "running"
	engineFailed   = "failed"
	engineSilent   = "silent"
)

type memoryEngineRow struct {
	Enabled bool      `json:"enabled"`
	SetBy   string    `json:"set_by"`
	SetAt   time.Time `json:"set_at"`
}

// memoryEngineReport is the last thing the supervisor said.
type memoryEngineReport struct {
	State string `json:"state"`
	Error string `json:"error"`
	// OwnModel is an engine that extracts with a model key of its own, so there is no model on
	// the Memory page to say whether it is in use.
	OwnModel bool      `json:"own_model"`
	At       time.Time `json:"at"`
}

// memoryEngineView is the switch and the engine together.
type memoryEngineView struct {
	// managed is whether Podium starts and stops the engine: a supervisor has reported.
	managed bool
	enabled bool
	state   string
	err     string
}

// memoryEngine reads the switch and what the engine is doing.
//
// Nobody having used the switch is on where memory is already in use, so an upgrade does not
// turn it off: a memory model was chosen, or the engine has one of its own. It is off
// otherwise, since an engine with no model remembers nothing.
func (s *AgentService) memoryEngine(ctx context.Context) (memoryEngineView, error) {
	report, err := s.memoryReport(ctx)
	if err != nil {
		return memoryEngineView{}, err
	}
	if report == nil {
		return memoryEngineView{enabled: true, state: engineSilent}, nil
	}
	v := memoryEngineView{managed: true, state: report.State, err: report.Error}
	if time.Since(report.At) > memoryEngineStale {
		v.state, v.err = engineSilent, ""
	}
	var row memoryEngineRow
	switch err := s.store.GetSetting(ctx, memoryEngineSettingKey, &row); {
	case err == nil:
		v.enabled = row.Enabled
		return v, nil
	case !errors.Is(err, store.ErrNotFound):
		return memoryEngineView{}, storeError(err)
	}
	_, chosen, err := s.memoryLLMRow(ctx)
	if err != nil {
		return memoryEngineView{}, err
	}
	v.enabled = chosen || report.OwnModel
	return v, nil
}

// memoryReport is the supervisor's last report, or nil when none has ever polled.
func (s *AgentService) memoryReport(ctx context.Context) (*memoryEngineReport, error) {
	if s.store == nil {
		return nil, nil
	}
	var r memoryEngineReport
	switch err := s.store.GetSetting(ctx, memoryReportKey, &r); {
	case errors.Is(err, store.ErrNotFound):
		return nil, nil
	case err != nil:
		return nil, storeError(err)
	}
	return &r, nil
}

// MemoryState is what a turn needs to know: whether memory is switched on, and whether it can
// be used right now. A turn is only offered a usable one, because the runtime fails a turn
// whose memory server does not answer.
func (s *AgentService) MemoryState(ctx context.Context) (enabled, usable bool) {
	if s.memory == nil {
		return false, false
	}
	v, err := s.memoryEngine(ctx)
	if err != nil {
		s.logger.WarnContext(ctx, "reading whether memory is on failed; this turn runs without it", "error", err)
		return false, false
	}
	switch {
	case !v.managed:
		return true, true
	case !v.enabled:
		return false, false
	case v.state == engineSilent:
		// The supervisor is gone, which is not to say the engine is: an install that went back
		// to running it without one, or a supervisor that cannot reach this conductor.
		checkCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		return true, s.memory.Ready(checkCtx) == nil
	}
	return true, v.state == engineRunning
}

// SetMemoryEnabled is the switch. The supervisor picks it up at its next poll.
func (s *AgentService) SetMemoryEnabled(
	ctx context.Context, req *connect.Request[agentv1.SetMemoryEnabledRequest],
) (*connect.Response[agentv1.SetMemoryEnabledResponse], error) {
	if s.memory == nil {
		return nil, notConfigured()
	}
	v, err := s.memoryEngine(ctx)
	if err != nil {
		return nil, err
	}
	if !v.managed {
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			errors.New("this host's memory service is not started and stopped from here"))
	}
	row := memoryEngineRow{Enabled: req.Msg.GetEnabled(), SetBy: Login(ctx), SetAt: time.Now().UTC()}
	if err := s.store.PutSetting(ctx, memoryEngineSettingKey, row); err != nil {
		return nil, storeError(err)
	}
	s.logger.InfoContext(ctx, "memory was switched", "enabled", row.Enabled, "login", row.SetBy)
	settings, err := s.memorySettings(ctx)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&agentv1.SetMemoryEnabledResponse{Settings: settings}), nil
}

// recordMemoryReport keeps what the supervisor said and answers with the switch.
func (s *AgentService) recordMemoryReport(ctx context.Context, in memoryEngineReport) (memoryEngineView, error) {
	last, err := s.memoryReport(ctx)
	if err != nil {
		return memoryEngineView{}, err
	}
	in.At = time.Now().UTC()
	if last == nil || last.State != in.State || last.Error != in.Error || last.OwnModel != in.OwnModel ||
		in.At.Sub(last.At) >= memoryReportEvery {
		if err := s.store.PutSetting(ctx, memoryReportKey, in); err != nil {
			return memoryEngineView{}, storeError(err)
		}
	}
	return s.memoryEngine(ctx)
}

// MemoryEngineHandler answers the supervisor's poll. Its bearer is the memory service's.
func (s *AgentService) MemoryEngineHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if s.env.MemoryLLMToken == "" || !ok ||
			subtle.ConstantTimeCompare([]byte(got), []byte(s.env.MemoryLLMToken)) != 1 {
			http.Error(w, "this route needs PODIUM_AGENT_MEMORY_LLM_TOKEN as its bearer", http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		var in memoryEngineReport
		if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&in); err != nil {
			http.Error(w, "the request is not a JSON object", http.StatusBadRequest)
			return
		}
		switch in.State {
		case engineOff, engineStarting, engineRunning, engineFailed:
		default:
			http.Error(w, "unknown state", http.StatusBadRequest)
			return
		}
		v, err := s.recordMemoryReport(r.Context(), in)
		if err != nil {
			// Not an answer: the supervisor then leaves the engine as it is.
			http.Error(w, "could not read whether memory is on", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"enabled": v.enabled})
	})
}
