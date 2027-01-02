package ghreview

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/store"
)

// fakeReviews is the inbox's reviews: what is open, and what was ever there.
type fakeReviews struct {
	mu   sync.Mutex
	open map[string]store.ReviewRequest // "login repo#n"
	ever map[string]bool
}

func reviewKey(login, repo string, n int) string { return fmt.Sprintf("%s %s#%d", login, repo, n) }

func (f *fakeReviews) IdentityLogin(_ context.Context, provider, id string) (string, error) {
	if provider == store.ProviderGitHub && id == "7" {
		return "ada@acme.com", nil
	}
	return "", store.ErrNotFound
}

func (f *fakeReviews) GitHubPeople(context.Context) ([]store.GitHubPerson, error) {
	return []store.GitHubPerson{{Login: "ada@acme.com", GitHubID: "7"}}, nil
}

func (f *fakeReviews) NotifyReview(_ context.Context, login string, r store.ReviewRequest) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	k := reviewKey(login, r.Repo, r.Number)
	f.open[k], f.ever[k] = r, true
	return nil
}

func (f *fakeReviews) NotifyReviewFound(ctx context.Context, login string, r store.ReviewRequest) (bool, error) {
	f.mu.Lock()
	had := f.ever[reviewKey(login, r.Repo, r.Number)]
	f.mu.Unlock()
	if had {
		return false, nil
	}
	return true, f.NotifyReview(ctx, login, r)
}

func (f *fakeReviews) ResolveReviews(_ context.Context, repo string, n int, login string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for k := range f.open {
		if k == reviewKey(login, repo, n) || (login == "" && k == reviewKey("ada@acme.com", repo, n)) {
			delete(f.open, k)
		}
	}
	return nil
}

func (f *fakeReviews) ResolveReviewsExcept(
	_ context.Context, login, _ string, still []store.ReviewRequest, _ time.Time,
) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	keep := map[string]bool{}
	for _, r := range still {
		keep[reviewKey(login, r.Repo, r.Number)] = true
	}
	for k := range f.open {
		if !keep[k] {
			delete(f.open, k)
		}
	}
	return nil
}

func reviewHarness(t *testing.T) (*harness, *fakeReviews) {
	h := newHarness(t)
	f := &fakeReviews{open: map[string]store.ReviewRequest{}, ever: map[string]bool{}}
	h.src.reviews, h.src.reviewPause = f, 0
	return h, f
}

// reviewPayload is a pull request event about somebody's review: a user's numeric id, or 0 for
// a request to a team.
func reviewPayload(action string, reviewer int64) map[string]any {
	p := map[string]any{
		"action":       action,
		"installation": map[string]any{"id": 42},
		"repository":   map[string]any{"name": "repo", "full_name": "acme/repo", "owner": map[string]any{"login": "acme"}},
		"sender":       map[string]any{"login": "podium[bot]", "type": "Bot", "id": 99},
		"pull_request": map[string]any{
			"number": 12, "title": "Fix tax rounding", "state": "open",
			"requested_reviewers": []any{map[string]any{"login": "ada", "id": 7}},
		},
	}
	user := map[string]any{"login": "ada", "id": reviewer}
	switch {
	case action == "submitted":
		// An approval with nothing written, which the conversation ignores.
		p["review"] = map[string]any{"id": 5, "body": "", "user": user}
	case reviewer == 0:
		p["requested_team"] = map[string]any{"name": "core"}
	default:
		p["requested_reviewer"] = user
	}
	return p
}

// A review asked of somebody in Podium is theirs until they give it, it is taken back or the
// pull request closes — even one asked by the App, whose own deliveries start nothing.
func TestAReviewAskedOfSomebodyIsOpenUntilItIsSettled(t *testing.T) {
	for i, end := range []struct{ event, action string }{
		{"pull_request_review", "submitted"},
		{"pull_request", "review_request_removed"},
		{"pull_request", "closed"},
	} {
		t.Run(end.action, func(t *testing.T) {
			h, f := reviewHarness(t)
			postWebhook(t, h, "pull_request", fmt.Sprintf("ask-%d", i), reviewPayload("review_requested", 7))
			require.Len(t, f.open, 1)
			assert.Equal(t, store.ReviewRequest{Repo: "acme/repo", Number: 12, Title: "Fix tax rounding", By: "podium[bot]"},
				f.open["ada@acme.com acme/repo#12"])

			postWebhook(t, h, end.event, fmt.Sprintf("end-%d", i), reviewPayload(end.action, 7))
			assert.Empty(t, f.open)
			assert.Empty(t, h.drainAll(), "none of it is anything said in the conversation")
		})
	}
}

func TestAReviewAskedOfATeamOrAStrangerIsNotKept(t *testing.T) {
	h, f := reviewHarness(t)
	postWebhook(t, h, "pull_request", "team", reviewPayload("review_requested", 0))
	postWebhook(t, h, "pull_request", "stranger", reviewPayload("review_requested", 8))
	assert.Empty(t, f.open)

	// Somebody else's review leaves Ada's.
	postWebhook(t, h, "pull_request", "ada", reviewPayload("review_requested", 7))
	postWebhook(t, h, "pull_request_review", "other", reviewPayload("submitted", 8))
	assert.Len(t, f.open, 1)
}

func TestAReopenedPullRequestAsksAgain(t *testing.T) {
	h, f := reviewHarness(t)
	postWebhook(t, h, "pull_request", "reopened", reviewPayload("reopened", 0))
	assert.Len(t, f.open, 1)
}

// The catch-up adds what waits on GitHub and was never heard of, closes what no longer does,
// and leaves everything alone when GitHub could not say.
func TestTheCatchUpFindsReviewsNoEventSaid(t *testing.T) {
	h, f := reviewHarness(t)
	ctx := context.Background()
	require.NoError(t, f.NotifyReview(ctx, "ada@acme.com", store.ReviewRequest{Repo: "acme/repo", Number: 1}))

	require.Error(t, h.src.findReviews(ctx))
	assert.Len(t, f.open, 1, "a failed search closes nothing")

	item := `{"number":12,"title":"Fix tax rounding","repository_url":"https://api.github.com/repos/acme/repo"}`
	h.stub.search = `{"total_count":250,"items":[` + item + `]}`
	require.NoError(t, h.src.findReviews(ctx))
	assert.Len(t, f.open, 2, "nor does one that is not the whole list")

	h.stub.search = `{"total_count":1,"items":[` + item + `]}`
	require.NoError(t, h.src.findReviews(ctx))
	require.Len(t, f.open, 1)
	assert.Equal(t, "Fix tax rounding", f.open["ada@acme.com acme/repo#12"].Title)

	assert.Len(t, h.stub.searches, 3, "a suspended installation is not searched")
	assert.Equal(t, "is:pr is:open archived:false user-review-requested:gh-7 user:acme", h.stub.searches[0])

	// Dismissed: still waiting on GitHub, and not put back.
	require.NoError(t, f.ResolveReviews(ctx, "acme/repo", 12, "ada@acme.com"))
	require.NoError(t, h.src.findReviews(ctx))
	assert.Empty(t, f.open)
}
