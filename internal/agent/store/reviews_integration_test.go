//go:build integration

package store

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func openReviews(t *testing.T, s *Store, login string) []Notification {
	t.Helper()
	rows, err := s.ListNotifications(context.Background(), login, true, 50)
	require.NoError(t, err)
	var out []Notification
	for _, n := range rows {
		if n.Kind == NotifyReviewRequest {
			out = append(out, n)
		}
	}
	return out
}

// A review asked of somebody is one item until it is settled. It names the pull request's chat
// only to somebody who may open it.
func TestAReviewRequestIsOneInboxItemUntilSettled(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	const ada, bob = "ada@acme.com", "bob@acme.com"
	r := ReviewRequest{Repo: "acme/shop", Number: 12, Title: "Fix rounding", By: "dana"}

	require.NoError(t, s.NotifyReview(ctx, ada, r))
	r.Title, r.By = "Fix tax rounding", ""
	require.NoError(t, s.NotifyReview(ctx, ada, r))
	require.NoError(t, s.NotifyReview(ctx, bob, r))
	got := openReviews(t, s, ada)
	require.Len(t, got, 1)
	assert.Equal(t, "Fix tax rounding", got[0].Detail)
	assert.Equal(t, "dana", got[0].Actor, "asked again by nobody named keeps who asked")
	assert.Equal(t, "acme/shop", got[0].PullRepo)
	assert.Equal(t, 12, got[0].PullNumber)
	assert.Empty(t, got[0].ChatID)

	chat, err := s.CreateMirrorChat(ctx, GitHubPullKey("acme/shop", 12), OriginGitHub, "ada", "#12: Fix tax rounding")
	require.NoError(t, err)
	_, err = s.AddChatParticipant(ctx, chat.ID, ada, OriginGitHub, time.Now())
	require.NoError(t, err)
	assert.Equal(t, chat.ID, openReviews(t, s, ada)[0].ChatID)
	got = openReviews(t, s, bob)
	require.Len(t, got, 1, "a chat they may not open does not hide the request")
	assert.Empty(t, got[0].ChatID)
	assert.Empty(t, got[0].ChatTitle)

	_, err = s.MarkNotificationsRead(ctx, ada, nil, true)
	require.NoError(t, err)
	assert.Len(t, openReviews(t, s, ada), 1, "mark all read leaves it")

	require.NoError(t, s.ResolveReviews(ctx, "acme/shop", 12, ada))
	assert.Empty(t, openReviews(t, s, ada))
	assert.Len(t, openReviews(t, s, bob), 1)
	require.NoError(t, s.ResolveReviews(ctx, "acme/shop", 12, ""))
	assert.Empty(t, openReviews(t, s, bob))

	// Found by the catch-up, a request they had before is not put back. Asked again, it is.
	added, err := s.NotifyReviewFound(ctx, ada, r)
	require.NoError(t, err)
	assert.False(t, added)
	require.NoError(t, s.NotifyReview(ctx, ada, r))
	assert.Len(t, openReviews(t, s, ada), 1)
}

func TestTheReviewCatchUpClosesOnlyWhatGitHubNoLongerLists(t *testing.T) {
	s := newStore(t)
	ctx := context.Background()
	const ada = "ada@acme.com"
	for _, r := range []ReviewRequest{{Repo: "acme/shop", Number: 1}, {Repo: "acme/shop", Number: 2}, {Repo: "other/lib", Number: 3}} {
		added, err := s.NotifyReviewFound(ctx, ada, r)
		require.NoError(t, err)
		assert.True(t, added)
	}
	still := []ReviewRequest{{Repo: "acme/shop", Number: 2}}
	require.NoError(t, s.ResolveReviewsExcept(ctx, ada, "Acme", still, time.Now().Add(-time.Hour)))
	assert.Len(t, openReviews(t, s, ada), 3, "newer than the search may know")

	require.NoError(t, s.ResolveReviewsExcept(ctx, ada, "Acme", still, time.Now().Add(time.Hour)))
	left := map[int]bool{}
	for _, n := range openReviews(t, s, ada) {
		left[n.PullNumber] = true
	}
	assert.Equal(t, map[int]bool{2: true, 3: true}, left, "another account's are not this search's to close")

	require.NoError(t, s.ResolveReviewsExcept(ctx, ada, "acme", nil, time.Now().Add(time.Hour)))
	assert.Len(t, openReviews(t, s, ada), 1)

	require.NoError(t, s.UpsertIdentity(ctx, Identity{Login: ada, Provider: ProviderGitHub, ExternalID: "7", Handle: "ada"}))
	people, err := s.GitHubPeople(ctx)
	require.NoError(t, err)
	assert.Equal(t, []GitHubPerson{{Login: ada, GitHubID: "7"}}, people)
}
