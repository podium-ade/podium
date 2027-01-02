package ghreview

// A pull request that asks somebody in Podium for their review, by name, is in their inbox
// until they give it (docs/agent.md, "Reviews asked of you"). The webhook says so as it
// happens. What it could not say — a request from before this deployment kept them, or made
// while it was down — is found by asking GitHub, at start and then every reviewCatchUp.
//
// A request to a team is not kept: nobody in particular is waited on.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/agent/store"
)

// ReviewInbox is where the reviews asked of people are kept. *store.Store is one.
type ReviewInbox interface {
	IdentityLogin(ctx context.Context, provider, externalID string) (string, error)
	GitHubPeople(ctx context.Context) ([]store.GitHubPerson, error)
	NotifyReview(ctx context.Context, login string, r store.ReviewRequest) error
	NotifyReviewFound(ctx context.Context, login string, r store.ReviewRequest) (bool, error)
	ResolveReviews(ctx context.Context, repo string, number int, login string) error
	ResolveReviewsExcept(ctx context.Context, login, owner string, still []store.ReviewRequest, before time.Time) error
}

const (
	reviewCatchUp = time.Hour
	// reviewPause keeps the catch-up under GitHub's thirty searches a minute.
	reviewPause = 2500 * time.Millisecond
	// reviewSearchLag is how far behind the webhook a search may be: a request newer than this
	// is not closed for being missing from one.
	reviewSearchLag = 10 * time.Minute
)

// watchReviews keeps the inbox in step with one delivery. Whoever caused it: a pull request
// this App opened asks people for their review too.
func (s *Source) watchReviews(ctx context.Context, event string, body []byte) {
	if s.reviews == nil || (event != "pull_request" && event != "pull_request_review") {
		return
	}
	var p struct {
		Action     string `json:"action"`
		Repository struct {
			FullName string `json:"full_name"`
		} `json:"repository"`
		Sender            User `json:"sender"`
		RequestedReviewer User `json:"requested_reviewer"`
		Review            struct {
			User User `json:"user"`
		} `json:"review"`
		PullRequest struct {
			Number             int    `json:"number"`
			Title              string `json:"title"`
			State              string `json:"state"`
			RequestedReviewers []User `json:"requested_reviewers"`
		} `json:"pull_request"`
	}
	if json.Unmarshal(body, &p) != nil || p.Repository.FullName == "" || p.PullRequest.Number == 0 {
		return
	}
	r := store.ReviewRequest{Repo: p.Repository.FullName, Number: p.PullRequest.Number, Title: p.PullRequest.Title}
	switch event + "." + p.Action {
	case "pull_request.review_requested":
		if p.PullRequest.State == "closed" {
			return
		}
		r.By = p.Sender.Login
		s.askReview(ctx, p.RequestedReviewer, r)
	case "pull_request.reopened":
		for _, u := range p.PullRequest.RequestedReviewers {
			s.askReview(ctx, u, r)
		}
	case "pull_request.review_request_removed":
		s.endReview(ctx, p.RequestedReviewer, r)
	case "pull_request_review.submitted":
		s.endReview(ctx, p.Review.User, r)
	case "pull_request.closed":
		if err := s.reviews.ResolveReviews(ctx, r.Repo, r.Number, ""); err != nil {
			s.logger.WarnContext(ctx, "github: closing a pull request's review requests failed", "error", err)
		}
	}
}

// askReview puts r in u's inbox, when u is somebody in Podium.
func (s *Source) askReview(ctx context.Context, u User, r store.ReviewRequest) {
	login := s.podiumLogin(ctx, u)
	if login == "" {
		return
	}
	if err := s.reviews.NotifyReview(ctx, login, r); err != nil {
		s.logger.WarnContext(ctx, "github: keeping a review request failed", "repo", r.Repo, "pr", r.Number, "error", err)
	}
}

// endReview closes r in u's inbox: they gave the review, or are no longer asked for it.
func (s *Source) endReview(ctx context.Context, u User, r store.ReviewRequest) {
	login := s.podiumLogin(ctx, u)
	if login == "" {
		return
	}
	if err := s.reviews.ResolveReviews(ctx, r.Repo, r.Number, login); err != nil {
		s.logger.WarnContext(ctx, "github: closing a review request failed", "repo", r.Repo, "pr", r.Number, "error", err)
	}
}

// podiumLogin is whose GitHub account u is, by its numeric id, which a rename keeps; "" for
// nobody's, and for a team's request, which names no user.
func (s *Source) podiumLogin(ctx context.Context, u User) string {
	if u.ID == 0 {
		return ""
	}
	login, err := s.reviews.IdentityLogin(ctx, store.ProviderGitHub, strconv.FormatInt(u.ID, 10))
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			s.logger.WarnContext(ctx, "github: resolving a reviewer failed", "login", u.Login, "error", err)
		}
		return ""
	}
	return login
}

// catchUpOnReviews asks GitHub what waits on each person, now and every reviewCatchUp.
func (s *Source) catchUpOnReviews(ctx context.Context) {
	for {
		if err := s.findReviews(ctx); err != nil && ctx.Err() == nil {
			s.logger.WarnContext(ctx, "github: looking for the reviews asked of people failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(reviewCatchUp):
		}
	}
}

// findReviews is one pass: each person's open requests in each account the App is installed on.
// What GitHub lists and the inbox never had is added, and what it no longer lists is closed. A
// search that failed or was cut short closes nothing.
func (s *Source) findReviews(ctx context.Context) error {
	people, err := s.reviews.GitHubPeople(ctx)
	if err != nil || len(people) == 0 {
		return err
	}
	installs, err := s.client.Installations(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, in := range installs {
		for _, p := range people {
			began := s.now()
			found, complete, err := s.client.ReviewsAskedOf(ctx, in.ID, in.Account.Login, p.GitHubID)
			if err != nil {
				var api *APIError
				if errors.As(err, &api) && (api.Status == http.StatusForbidden || api.Status == http.StatusTooManyRequests) {
					// Out of searches. The next pass goes on.
					return errors.Join(append(errs, err)...)
				}
				errs = append(errs, err)
			}
			for _, r := range found {
				if _, err := s.reviews.NotifyReviewFound(ctx, p.Login, r); err != nil {
					errs = append(errs, err)
				}
			}
			if err == nil && complete {
				if err := s.reviews.ResolveReviewsExcept(
					ctx, p.Login, in.Account.Login, found, began.Add(-reviewSearchLag)); err != nil {
					errs = append(errs, err)
				}
			}
			select {
			case <-ctx.Done():
				return errors.Join(errs...)
			case <-time.After(s.reviewPause):
			}
		}
	}
	return errors.Join(errs...)
}

// Installation is one account the App is installed on.
type Installation struct {
	ID      int64 `json:"id"`
	Account struct {
		Login string `json:"login"`
	} `json:"account"`
	SuspendedAt *time.Time `json:"suspended_at"`
}

// Installations is GET /app/installations, without the suspended ones, whose tokens are refused.
func (c *restClient) Installations(ctx context.Context) ([]Installation, error) {
	var all, out []Installation
	if err := c.do(ctx, 0, http.MethodGet, "/app/installations?per_page=100", nil, &all); err != nil {
		return nil, err
	}
	for _, in := range all {
		if in.ID != 0 && in.Account.Login != "" && in.SuspendedAt == nil {
			out = append(out, in)
		}
	}
	return out, nil
}

// ReviewsAskedOf is the open pull requests in owner's repositories that ask for the review of
// the account numbered githubID, by name. complete is whether that is all of them.
func (c *restClient) ReviewsAskedOf(
	ctx context.Context, installID int64, owner, githubID string,
) (found []store.ReviewRequest, complete bool, err error) {
	// A search takes a login, and the one on record may since have been renamed.
	var who User
	if err := c.do(ctx, installID, http.MethodGet, "/user/"+url.PathEscape(githubID), nil, &who); err != nil {
		return nil, false, err
	}
	if who.Login == "" {
		return nil, false, fmt.Errorf("github: account %s has no login", githubID)
	}
	q := fmt.Sprintf("is:pr is:open archived:false user-review-requested:%s user:%s", who.Login, owner)
	var out struct {
		Total      int  `json:"total_count"`
		Incomplete bool `json:"incomplete_results"`
		Items      []struct {
			Number        int    `json:"number"`
			Title         string `json:"title"`
			RepositoryURL string `json:"repository_url"`
		} `json:"items"`
	}
	path := "/search/issues?per_page=100&q=" + url.QueryEscape(q)
	if err := c.do(ctx, installID, http.MethodGet, path, nil, &out); err != nil {
		return nil, false, err
	}
	for _, it := range out.Items {
		_, repo, ok := strings.Cut(it.RepositoryURL, "/repos/")
		if !ok || it.Number == 0 {
			continue
		}
		found = append(found, store.ReviewRequest{Repo: repo, Number: it.Number, Title: it.Title})
	}
	return found, !out.Incomplete && len(found) == out.Total, nil
}
