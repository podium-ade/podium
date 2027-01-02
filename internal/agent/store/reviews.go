package store

import (
	"context"
	"fmt"
	"strings"
	"time"

	db "github.com/podium-ade/podium/internal/agent/store/db"
)

// ReviewRequest is a pull request somebody was asked to review.
type ReviewRequest struct {
	// Repo is "<owner>/<name>" as GitHub names it, which the pull request's conversation is
	// keyed by too (GitHubPullKey).
	Repo   string
	Number int
	Title  string
	// By is the GitHub login that asked; empty when nothing said.
	By string
}

// GitHubPerson is somebody in Podium and the GitHub account they proved, by its numeric id.
type GitHubPerson struct {
	Login    string
	GitHubID string
}

// GitHubPeople is everybody in Podium with a GitHub account.
func (s *Store) GitHubPeople(ctx context.Context) ([]GitHubPerson, error) {
	rows, err := s.q.GitHubPeople(ctx)
	if err != nil {
		return nil, fmt.Errorf("list the people with a GitHub account: %w", err)
	}
	out := make([]GitHubPerson, 0, len(rows))
	for _, r := range rows {
		out = append(out, GitHubPerson{Login: r.Login, GitHubID: r.ExternalID})
	}
	return out, nil
}

// NotifyReview puts a review asked of login in their inbox, where it stays until they give it,
// the request is taken back or the pull request closes (0064).
func (s *Store) NotifyReview(ctx context.Context, login string, r ReviewRequest) error {
	if login == "" || r.Repo == "" || r.Number <= 0 {
		return nil
	}
	if err := s.q.NotifyReview(ctx, db.NotifyReviewParams{
		Login: login, Repo: r.Repo, Number: int32(r.Number), Actor: r.By, Detail: strings.TrimSpace(r.Title),
	}); err != nil {
		return fmt.Errorf("put a review in %s's inbox: %w", login, err)
	}
	return nil
}

// NotifyReviewFound is NotifyReview for a request found by asking GitHub. One login had an item
// for before is left alone, since they dismissed it. It reports whether it put one there.
func (s *Store) NotifyReviewFound(ctx context.Context, login string, r ReviewRequest) (bool, error) {
	if login == "" || r.Repo == "" || r.Number <= 0 {
		return false, nil
	}
	n, err := s.q.NotifyReviewFound(ctx, db.NotifyReviewFoundParams{
		Login: login, Repo: r.Repo, Number: int32(r.Number), Detail: strings.TrimSpace(r.Title),
	})
	if err != nil {
		return false, fmt.Errorf("put a review in %s's inbox: %w", login, err)
	}
	return n > 0, nil
}

// ResolveReviews closes the open request for login's review of a pull request, or everybody's
// when login is empty.
func (s *Store) ResolveReviews(ctx context.Context, repo string, number int, login string) error {
	if _, err := s.q.ResolveReviews(ctx, db.ResolveReviewsParams{
		Repo: repo, Number: int32(number), Login: login,
	}); err != nil {
		return fmt.Errorf("close the reviews asked on %s#%d: %w", repo, number, err)
	}
	return nil
}

// ResolveReviewsExcept closes login's open requests in owner's repositories that GitHub no
// longer lists: still is the ones it does, and a request newer than before is left alone.
func (s *Store) ResolveReviewsExcept(
	ctx context.Context, login, owner string, still []ReviewRequest, before time.Time,
) error {
	refs := make([]string, 0, len(still))
	for _, r := range still {
		refs = append(refs, fmt.Sprintf("%s#%d", r.Repo, r.Number))
	}
	if _, err := s.q.ResolveReviewsExcept(ctx, db.ResolveReviewsExceptParams{
		Login: login, Owner: owner, Still: refs, Before: before,
	}); err != nil {
		return fmt.Errorf("close the reviews %s is no longer asked for: %w", login, err)
	}
	return nil
}
