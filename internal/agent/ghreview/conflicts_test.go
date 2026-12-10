package ghreview

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/store"
)

// conflictsAPI is GitHub as a branch's pull requests are read from it for conflicts. list is
// GET pulls; pulls is each GET pulls/{n}, one answer per read and the last repeated.
type conflictsAPI struct {
	mu     sync.Mutex
	list   []map[string]any
	pulls  map[string][]map[string]any
	reads  []string
	listed []string
}

func (a *conflictsAPI) serve(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/app/installations/") {
		_ = json.NewEncoder(w).Encode(map[string]any{"token": "t", "expires_at": time.Now().Add(time.Hour)})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if r.URL.Path == "/repos/acme/api/pulls" {
		a.listed = append(a.listed, r.URL.RawQuery)
		_ = json.NewEncoder(w).Encode(a.list)
		return
	}
	a.reads = append(a.reads, r.URL.Path)
	answers := a.pulls[r.URL.Path]
	if len(answers) == 0 {
		http.NotFound(w, r)
		return
	}
	body := answers[0]
	if len(answers) > 1 {
		a.pulls[r.URL.Path] = answers[1:]
	}
	_ = json.NewEncoder(w).Encode(body)
}

func (a *conflictsAPI) readCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.reads)
}

// conflictPull is a pull request on main as GitHub reads it: mergeable is nil while GitHub works
// it out.
func conflictPull(n int, updated time.Time, state string, mergeable *bool) map[string]any {
	return map[string]any{
		"number": n, "title": "PR " + strings.Repeat("x", n%3), "state": "open", "draft": false,
		"html_url":   "https://github.com/acme/api/pull/" + strconv.Itoa(n),
		"user":       map[string]any{"login": "pat", "type": "User", "id": 7},
		"created_at": updated.Add(-time.Hour).Format(time.RFC3339), "updated_at": updated.Format(time.RFC3339),
		"head":      map[string]any{"ref": "feature-" + strconv.Itoa(n), "sha": "head" + strconv.Itoa(n)},
		"base":      map[string]any{"ref": "main", "sha": "base1"},
		"mergeable": mergeable, "mergeable_state": state,
	}
}

type conflictsHarness struct {
	src    *Source
	api    *conflictsAPI
	mu     sync.Mutex
	kept   []store.GitHubDelivery
	want   bool
	within time.Duration
}

func newConflictsHarness(t *testing.T) *conflictsHarness {
	t.Helper()
	h := &conflictsHarness{api: &conflictsAPI{pulls: map[string][]map[string]any{}}, want: true}
	srv := httptest.NewServer(http.HandlerFunc(h.api.serve))
	t.Cleanup(srv.Close)
	src, err := NewSource(SourceOptions{
		AppID: "1", PrivateKey: testKey(t), WebhookSecret: testSecret, Listen: "127.0.0.1:0", APIURL: srv.URL,
		Session: func(context.Context, string) (time.Time, bool) { return time.Time{}, false },
		Logger:  slog.New(slog.DiscardHandler),
		Clock:   func() time.Time { return routineNow },
		Routines: func(_ context.Context, d store.GitHubDelivery) (int, error) {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.kept = append(h.kept, d)
			return 1, nil
		},
		ConflictWindow: func(_ context.Context, repo string) (bool, time.Duration, error) {
			assert.Equal(t, "acme/api", repo)
			return h.want, h.within, nil
		},
	})
	require.NoError(t, err)
	src.slug = "podium"
	src.conflictSettle, src.conflictRetry = 0, 0
	h.src = src
	return h
}

func (h *conflictsHarness) deliver(t *testing.T, event string, v map[string]any) {
	t.Helper()
	v["installation"] = map[string]any{"id": 42}
	v["repository"] = map[string]any{"full_name": "acme/api"}
	h.src.watchConflicts(context.Background(), event, ghBody(t, v))
	h.src.checksWG.Wait()
}

func merged() map[string]any {
	return map[string]any{"action": "closed", "pull_request": map[string]any{
		"number": 1, "merged": true, "base": map[string]any{"ref": "main"},
	}}
}

func yes() *bool { v := true; return &v }
func no() *bool  { v := false; return &v }

func TestAMergeKeepsEachPullRequestOnItsBaseThatNowConflicts(t *testing.T) {
	h := newConflictsHarness(t)
	h.within = 4 * 24 * time.Hour
	recent := routineNow.Add(-time.Hour)
	h.api.list = []map[string]any{
		conflictPull(42, recent, "", nil), conflictPull(43, recent, "", nil), conflictPull(44, recent, "", nil),
		// Last updated before the window: every one after it is older still.
		conflictPull(9, routineNow.Add(-5*24*time.Hour), "", nil),
		conflictPull(8, routineNow.Add(-6*24*time.Hour), "", nil),
	}
	h.api.pulls["/repos/acme/api/pulls/42"] = []map[string]any{conflictPull(42, recent, "dirty", no())}
	h.api.pulls["/repos/acme/api/pulls/43"] = []map[string]any{conflictPull(43, recent, "clean", yes())}
	// GitHub had not worked 44 out on the first read.
	h.api.pulls["/repos/acme/api/pulls/44"] = []map[string]any{
		conflictPull(44, recent, "unknown", nil), conflictPull(44, recent, "dirty", no()),
	}

	h.deliver(t, "pull_request", merged())

	require.Len(t, h.api.listed, 1)
	assert.Contains(t, h.api.listed[0], "base=main")
	assert.Contains(t, h.api.listed[0], "sort=updated")
	assert.Contains(t, h.api.listed[0], "direction=desc")
	assert.NotContains(t, h.api.reads, "/repos/acme/api/pulls/9", "older than every routine's window: not read")
	assert.NotContains(t, h.api.reads, "/repos/acme/api/pulls/8")
	assert.Equal(t, 2, strings.Count(strings.Join(h.api.reads, " "), "/pulls/44"), "read again until GitHub knows")

	require.Len(t, h.kept, 2, "the two that conflict, and not the clean one")
	d := h.kept[0]
	assert.Equal(t, "conflict:acme/api#42@head42", d.DeliveryID, "once per pull request and head commit")
	assert.Equal(t, []string{store.GitHubConflictEvent}, d.Events)
	assert.Equal(t, "acme/api", d.Repo)
	assert.Equal(t, store.GitHubPullSubject("acme/api", 42), d.SubjectKey, "in the pull request's conversation")
	assert.Equal(t, "pat", d.Facts.Actor, "conditions on people are asked about its author")
	assert.Equal(t, "7", d.Facts.ActorID)
	assert.True(t, d.Facts.Pull)
	assert.Equal(t, "main", d.Facts.Base)
	assert.Equal(t, recent, d.Facts.Updated)
	assert.Equal(t, recent.Add(-time.Hour), d.Facts.Opened)

	var ev struct {
		Type   string         `json:"type"`
		Action string         `json:"action"`
		URL    string         `json:"url"`
		Data   map[string]any `json:"data"`
	}
	require.NoError(t, json.Unmarshal(d.Payload, &ev))
	assert.Equal(t, "pull_request", ev.Type)
	assert.Equal(t, "conflicted", ev.Action)
	assert.Equal(t, "https://github.com/acme/api/pull/42", ev.URL)
	assert.Equal(t, "main", ev.Data["base_branch"])
	assert.Equal(t, "feature-42", ev.Data["head_branch"])
	assert.Equal(t, "head42", ev.Data["head_sha"])
	assert.Equal(t, "conflict:acme/api#44@head44", h.kept[1].DeliveryID)
}

func TestAPullRequestGitHubNeverWorksOutIsLeftForNextTime(t *testing.T) {
	h := newConflictsHarness(t)
	h.api.list = []map[string]any{conflictPull(42, routineNow, "", nil)}
	h.api.pulls["/repos/acme/api/pulls/42"] = []map[string]any{conflictPull(42, routineNow, "unknown", nil)}

	h.deliver(t, "pull_request", merged())

	assert.Empty(t, h.kept)
	assert.Equal(t, conflictAttempts, h.api.readCount(), "read a bounded number of times")
}

func TestNewCommitsOnAPullRequestReadThatOneAlone(t *testing.T) {
	h := newConflictsHarness(t)
	h.api.pulls["/repos/acme/api/pulls/42"] = []map[string]any{conflictPull(42, routineNow, "dirty", no())}

	h.deliver(t, "pull_request", map[string]any{"action": "synchronize", "pull_request": map[string]any{
		"number": 42, "base": map[string]any{"ref": "main"},
	}})

	assert.Empty(t, h.api.listed, "no listing: the delivery named the pull request")
	assert.Equal(t, []string{"/repos/acme/api/pulls/42"}, h.api.reads)
	require.Len(t, h.kept, 1)
	assert.Equal(t, "conflict:acme/api#42@head42", h.kept[0].DeliveryID)
}

func TestAPushToABranchReadsItsPullRequests(t *testing.T) {
	h := newConflictsHarness(t)
	h.api.list = []map[string]any{conflictPull(42, routineNow, "", nil)}
	h.api.pulls["/repos/acme/api/pulls/42"] = []map[string]any{conflictPull(42, routineNow, "dirty", no())}

	h.deliver(t, "push", map[string]any{"ref": "refs/heads/release/2.0"})

	require.Len(t, h.api.listed, 1)
	assert.Contains(t, h.api.listed[0], "base=release%2F2.0", "the branch name is escaped")
	assert.Len(t, h.kept, 1)
}

func TestNothingIsReadWhenNoRoutineAsksForConflicts(t *testing.T) {
	h := newConflictsHarness(t)
	h.want = false
	h.api.list = []map[string]any{conflictPull(42, routineNow, "", nil)}

	h.deliver(t, "pull_request", merged())

	assert.Empty(t, h.api.listed)
	assert.Empty(t, h.api.reads)
	assert.Empty(t, h.kept)
}

func TestASourceWithoutAConflictWindowLooksForNone(t *testing.T) {
	h := newConflictsHarness(t)
	h.src.conflictWindow = nil
	h.api.list = []map[string]any{conflictPull(42, routineNow, "", nil)}

	h.deliver(t, "pull_request", merged())

	assert.Empty(t, h.api.listed)
}

func TestWhatSetsOffAConflictCheck(t *testing.T) {
	repo := map[string]any{"full_name": "acme/api"}
	install := map[string]any{"id": 42}
	body := func(v map[string]any) []byte {
		v["repository"], v["installation"] = repo, install
		raw, _ := json.Marshal(v)
		return raw
	}
	for _, tc := range []struct {
		name  string
		event string
		body  map[string]any
		want  conflictCheck
		ok    bool
	}{
		{"a merge", "pull_request", merged(), conflictCheck{repo: "acme/api", install: 42, base: "main"}, true},
		{"closed unmerged", "pull_request", map[string]any{"action": "closed", "pull_request": map[string]any{
			"number": 1, "merged": false, "base": map[string]any{"ref": "main"}}}, conflictCheck{}, false},
		{"opened", "pull_request", map[string]any{"action": "opened", "pull_request": map[string]any{"number": 5}},
			conflictCheck{repo: "acme/api", install: 42, pull: 5}, true},
		{"labeled", "pull_request", map[string]any{"action": "labeled", "pull_request": map[string]any{"number": 5}},
			conflictCheck{}, false},
		{"a push to a branch", "push", map[string]any{"ref": "refs/heads/main"},
			conflictCheck{repo: "acme/api", install: 42, base: "main"}, true},
		{"a deleted branch", "push", map[string]any{"ref": "refs/heads/main", "deleted": true}, conflictCheck{}, false},
		{"a tag", "push", map[string]any{"ref": "refs/tags/v1"}, conflictCheck{}, false},
		{"a workflow run", "workflow_run", map[string]any{"action": "completed"}, conflictCheck{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := conflictTrigger(tc.event, body(tc.body))
			assert.Equal(t, tc.ok, ok)
			assert.Equal(t, tc.want, got)
		})
	}
	_, ok := conflictTrigger("push", []byte(`{"ref":"refs/heads/main","repository":{"full_name":"acme/api"}}`))
	assert.False(t, ok, "no installation to read as")
}

func TestOpenPullsOnStopsAtAHundred(t *testing.T) {
	page := func(from int) []ghConflictPull {
		out := make([]ghConflictPull, 100)
		for i := range out {
			out[i] = ghConflictPull{Number: from + i, UpdatedAt: routineNow.Format(time.RFC3339)}
		}
		return out
	}
	calls := 0
	get := func(_ context.Context, _ string, out any) error {
		calls++
		*(out.(*[]ghConflictPull)) = page(calls * 100)
		return nil
	}
	got, err := openPullsOn(context.Background(), get, "acme/api", "main", 0, routineNow)
	require.NoError(t, err)
	assert.Len(t, got, maxConflictPulls)
	assert.Equal(t, 1, calls, "one page holds the hundred")
}
