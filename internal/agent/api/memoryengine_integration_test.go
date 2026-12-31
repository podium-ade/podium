//go:build integration

package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/config"
	"github.com/podium-ade/podium/internal/agent/store"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
)

func engineService(st *store.Store, mem *fakeMemory) *AgentService {
	return NewAgentService(AgentServiceOptions{
		Store: st, Memory: mem, Env: config.Config{MemoryLLMToken: "llm-token"}, Logger: quietLogger(),
	})
}

// poll is one report from the supervisor; it answers whether the engine is wanted.
func poll(t *testing.T, svc *AgentService, body string) bool {
	t.Helper()
	rec := pollWith(svc, "llm-token", body)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out struct {
		Enabled bool `json:"enabled"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Enabled
}

func pollWith(svc *AgentService, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, MemoryEnginePath, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	svc.MemoryEngineHandler().ServeHTTP(rec, req)
	return rec
}

func state(svc *AgentService) [2]bool {
	enabled, usable := svc.MemoryState(context.Background())
	return [2]bool{enabled, usable}
}

func TestMemoryIsSwitchedOnAndOffFromThePage(t *testing.T) {
	ctx := context.Background()
	st := newStore(t)
	svc := engineService(st, &fakeMemory{})

	assert.Equal(t, [2]bool{true, true}, state(svc), "a memory service with no supervisor is always on")
	_, err := svc.SetMemoryEnabled(ctx, connect.NewRequest(&agentv1.SetMemoryEnabledRequest{Enabled: false}))
	assert.Equal(t, connect.CodeFailedPrecondition, connect.CodeOf(err), "and there is nothing to switch")

	assert.False(t, poll(t, svc, `{"state":"off"}`), "a new install is off until somebody turns it on")
	assert.Equal(t, [2]bool{false, false}, state(svc))

	res, err := svc.SetMemoryEnabled(ctx, connect.NewRequest(&agentv1.SetMemoryEnabledRequest{Enabled: true}))
	require.NoError(t, err)
	assert.True(t, res.Msg.GetSettings().GetManaged())
	assert.True(t, res.Msg.GetSettings().GetEnabled())
	assert.Equal(t, "off", res.Msg.GetSettings().GetEngineState(), "it has not started yet")

	assert.True(t, poll(t, svc, `{"state":"starting"}`))
	assert.Equal(t, [2]bool{true, false}, state(svc), "on, and no turn is offered it yet")
	assert.True(t, poll(t, svc, `{"state":"running"}`))
	assert.Equal(t, [2]bool{true, true}, state(svc))

	// The supervisor polls one conductor. Another on the same database knows as much.
	assert.Equal(t, [2]bool{true, true}, state(engineService(st, &fakeMemory{})))

	poll(t, svc, `{"state":"failed","error":"database \"podium_memory\" does not exist"}`)
	got, err := svc.GetMemorySettings(ctx, connect.NewRequest(&agentv1.GetMemorySettingsRequest{}))
	require.NoError(t, err)
	assert.Equal(t, `database "podium_memory" does not exist`, got.Msg.GetSettings().GetEngineError())
	assert.Equal(t, [2]bool{true, false}, state(svc))
}

// An upgrade puts a supervisor in front of a memory that is in use, and nobody has touched the
// switch: it has to come up on.
func TestAnUpgradeDoesNotSwitchOffAMemoryInUse(t *testing.T) {
	t.Run("a model was chosen on the page", func(t *testing.T) {
		st := newStore(t)
		require.NoError(t, st.PutSetting(context.Background(), memoryLLMSettingKey,
			memoryLLMRow{Provider: ProviderAnthropic, Model: "claude-haiku-5-5"}))
		assert.True(t, poll(t, engineService(st, &fakeMemory{}), `{"state":"off"}`))
	})
	t.Run("the engine has a model of its own", func(t *testing.T) {
		assert.True(t, poll(t, engineService(newStore(t), &fakeMemory{}), `{"state":"off","own_model":true}`))
	})
}

// A supervisor that went quiet is asked about at the engine itself: the install may have gone
// back to running it without one.
func TestASilentSupervisorIsNotADeadEngine(t *testing.T) {
	ctx := context.Background()
	st := newStore(t)
	require.NoError(t, st.PutSetting(ctx, memoryReportKey,
		memoryEngineReport{State: engineRunning, OwnModel: true, At: time.Now().Add(-time.Minute)}))

	assert.Equal(t, [2]bool{true, true}, state(engineService(st, &fakeMemory{})))
	down := engineService(st, &fakeMemory{err: errors.New("connection refused")})
	assert.Equal(t, [2]bool{true, false}, state(down))
	got, err := down.GetMemorySettings(ctx, connect.NewRequest(&agentv1.GetMemorySettingsRequest{}))
	require.NoError(t, err)
	assert.Equal(t, engineSilent, got.Msg.GetSettings().GetEngineState())
}

func TestTheEngineRouteTakesOnlyTheSupervisor(t *testing.T) {
	svc := engineService(newStore(t), &fakeMemory{})
	assert.Equal(t, http.StatusUnauthorized, pollWith(svc, "wrong", `{"state":"running"}`).Code)
	assert.Equal(t, http.StatusUnauthorized, pollWith(svc, "", `{"state":"running"}`).Code)
	assert.Equal(t, http.StatusBadRequest, pollWith(svc, "llm-token", `{"state":"dancing"}`).Code)
	assert.Equal(t, http.StatusBadRequest, pollWith(svc, "llm-token", `nope`).Code)
	assert.Equal(t, [2]bool{true, true}, state(svc), "none of those was a report")
}
