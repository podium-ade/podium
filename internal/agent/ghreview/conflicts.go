package ghreview

// "Has conflicts" (docs/agent.md, "On a GitHub event"). GitHub sends nothing when a pull
// request stops being mergeable: what usually does it is another pull request merging into
// the base branch, and the pull request that now conflicts is not touched, so no delivery is
// about it. A routine that resolves conflicts wants one event per pull request that has them,
// in that pull request's conversation.
//
// So whenever a base branch moves — a pull request merged into it, or a push to it — its open
// pull requests are read from GitHub, most recently updated first, and each one GitHub says
// cannot be merged for conflicts ("dirty") is kept for routines as one event,
// "pull_request.conflicted". A pull request that gets new commits, or is opened, is read on
// its own. Only as far back as the routines asking for the event count a pull request's age,
// and only when one asks in that repository.
//
// The event's delivery id is the pull request and its head commit. A pull request is given to
// a routine once per head: when a fix is pushed and conflicts again later, or its author
// pushes, it is given again; when the routine could not resolve it and pushed nothing, every
// later push to the base does not ask again.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/agent/store"
)

// ConflictWindow reports whether a routine asks for conflicts on repo, and the widest age of
// pull request any of them counts, 0 for any. The conductor's store implements it.
type ConflictWindow func(ctx context.Context, repo string) (want bool, within time.Duration, err error)

const (
	// conflictSettle is how long after a base moves its pull requests are read: GitHub works
	// out whether each can still merge in the background after the push, and a merge sends a
	// pull_request and a push delivery together, which then cost one read.
	conflictSettle = 10 * time.Second
	// conflictRetry is how long to wait before reading again the pull requests GitHub had not
	// worked out yet, and conflictAttempts how many reads each gets before it is left for the
	// next time its base moves.
	conflictRetry    = 5 * time.Second
	conflictAttempts = 4
	// conflictReadTimeout bounds one look at a base's pull requests, every read of it.
	conflictReadTimeout = 3 * time.Minute
	// maxConflictPulls bounds the pull requests read for one base: a repository with hundreds
	// open is read newest first, and a routine that wants every one of them has a check this
	// far down the list only.
	maxConflictPulls = 100
)

// conflictCheck is a delivery that can change whether pull requests conflict: a base that
// moved, whose open pull requests are read, or one pull request that changed, read alone.
type conflictCheck struct {
	repo    string
	install int64
	base    string
	pull    int
}

func (c conflictCheck) key() string {
	if c.pull > 0 {
		return fmt.Sprintf("%s#%d", strings.ToLower(c.repo), c.pull)
	}
	return strings.ToLower(c.repo) + "@" + c.base
}

// conflictTrigger reads a delivery as something to check for conflicts. ok is false for
// anything else.
func conflictTrigger(event string, body []byte) (conflictCheck, bool) {
	var p struct {
		Action  string `json:"action"`
		Ref     string `json:"ref"`
		Deleted bool   `json:"deleted"`
		Number  int    `json:"number"`
		PR      struct {
			Number int  `json:"number"`
			Merged bool `json:"merged"`
			Base   struct {
				Ref string `json:"ref"`
			} `json:"base"`
		} `json:"pull_request"`
		Installation struct {
			ID int64 `json:"id"`
		} `json:"installation"`
		Repository struct {
			FullName string `json:"full_name"`
		} `json:"repository"`
	}
	if json.Unmarshal(body, &p) != nil || p.Repository.FullName == "" || p.Installation.ID == 0 {
		return conflictCheck{}, false
	}
	c := conflictCheck{repo: p.Repository.FullName, install: p.Installation.ID}
	switch event {
	case "push":
		branch, ok := strings.CutPrefix(p.Ref, "refs/heads/")
		if !ok || branch == "" || p.Deleted {
			return conflictCheck{}, false
		}
		c.base = branch
	case "pull_request":
		switch p.Action {
		case "closed":
			// A merge moved its base. One closed unmerged changed nothing else.
			if !p.PR.Merged || p.PR.Base.Ref == "" {
				return conflictCheck{}, false
			}
			c.base = p.PR.Base.Ref
		case "opened", "reopened", "synchronize", "ready_for_review", "edited":
			// edited is a base branch changed, among other things; reading one pull request
			// is cheap enough not to tell them apart.
			if p.PR.Number <= 0 {
				return conflictCheck{}, false
			}
			c.pull = p.PR.Number
		default:
			return conflictCheck{}, false
		}
	default:
		return conflictCheck{}, false
	}
	return c, true
}

// watchConflicts reads a delivery's pull requests for conflicts, after conflictSettle, and
// keeps each that has them for routines. The webhook is not kept waiting for it. A delivery
// about a base or pull request already waiting to be read is that read's; one that comes while
// it is reading is read again once it ends, so the last change is never lost to one before it.
func (s *Source) watchConflicts(ctx context.Context, event string, body []byte) {
	if s.routines == nil || s.conflictWindow == nil {
		return
	}
	c, ok := conflictTrigger(event, body)
	if !ok {
		return
	}
	key := c.key()
	s.mu.Lock()
	if s.conflicting == nil {
		s.conflicting = map[string]bool{}
	}
	if _, waiting := s.conflicting[key]; waiting {
		s.conflicting[key] = true
		s.mu.Unlock()
		return
	}
	s.conflicting[key] = false
	s.mu.Unlock()

	ctx = context.WithoutCancel(ctx)
	s.checksWG.Add(1)
	go func() {
		defer s.checksWG.Done()
		for {
			if s.conflictSettle > 0 {
				time.Sleep(s.conflictSettle)
			}
			// What came in while this one settled is read now, not again after it.
			s.mu.Lock()
			s.conflicting[key] = false
			s.mu.Unlock()
			s.keepConflicts(ctx, c)
			s.mu.Lock()
			again := s.conflicting[key]
			if !again {
				delete(s.conflicting, key)
				s.mu.Unlock()
				return
			}
			s.mu.Unlock()
		}
	}()
}

// ghConflictPull is a pull request as GET pulls lists it, and GET pulls/{n} reads it with
// whether it can merge.
type ghConflictPull struct {
	Number    int    `json:"number"`
	Title     string `json:"title"`
	State     string `json:"state"`
	Draft     bool   `json:"draft"`
	HTMLURL   string `json:"html_url"`
	User      User   `json:"user"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
	Head      struct {
		Ref string `json:"ref"`
		SHA string `json:"sha"`
	} `json:"head"`
	Base struct {
		Ref string `json:"ref"`
		SHA string `json:"sha"`
	} `json:"base"`
	// Mergeable is nil while GitHub works it out; MergeableState is "dirty" for conflicts.
	Mergeable      *bool  `json:"mergeable"`
	MergeableState string `json:"mergeable_state"`
}

func (p ghConflictPull) updated() time.Time { return parseGitHubTime(p.UpdatedAt) }

// keepConflicts reads c's pull requests and keeps each that has conflicts for routines.
func (s *Source) keepConflicts(ctx context.Context, c conflictCheck) {
	ctx, cancel := context.WithTimeout(ctx, conflictReadTimeout)
	defer cancel()
	want, within, err := s.conflictWindow(ctx, c.repo)
	if err != nil {
		s.logger.WarnContext(ctx, "github: asking whether routines want a repository's conflicts failed",
			"repo", c.repo, "error", err)
		return
	}
	if !want {
		return
	}
	get := func(ctx context.Context, path string, out any) error {
		return s.client.do(ctx, c.install, http.MethodGet, path, nil, out)
	}
	var numbers []int
	if c.pull > 0 {
		numbers = []int{c.pull}
	} else {
		if numbers, err = openPullsOn(ctx, get, c.repo, c.base, within, s.now()); err != nil {
			s.logger.WarnContext(ctx, "github: listing a branch's pull requests for conflicts failed",
				"repo", c.repo, "base", c.base, "error", err)
			return
		}
	}
	kept, unknown := 0, 0
	for attempt := 1; len(numbers) > 0; attempt++ {
		var later []int
		for _, n := range numbers {
			var p ghConflictPull
			if err := get(ctx, fmt.Sprintf("/repos/%s/pulls/%d", c.repo, n), &p); err != nil {
				s.logger.WarnContext(ctx, "github: reading a pull request for conflicts failed",
					"repo", c.repo, "pr", n, "error", err)
				continue
			}
			switch {
			case p.State != "open":
			case p.Mergeable == nil || p.MergeableState == "unknown":
				later = append(later, n)
			case p.MergeableState == "dirty":
				kept += s.keepConflict(ctx, c.repo, p)
			}
		}
		if len(later) == 0 || attempt >= conflictAttempts {
			unknown = len(later)
			break
		}
		numbers = later
		select {
		case <-ctx.Done():
			return
		case <-time.After(s.conflictRetry):
		}
	}
	if unknown > 0 {
		s.logger.InfoContext(ctx, "github: GitHub had not worked out whether some pull requests can merge; "+
			"they are read again when their base moves or they change",
			"repo", c.repo, "base", c.base, "pull_requests", unknown)
	}
	if kept > 0 {
		s.logger.InfoContext(ctx, "github: kept pull requests with conflicts for routines",
			"repo", c.repo, "base", c.base, "pr", c.pull, "routines", kept)
	}
}

// openPullsOn is the open pull requests on base, most recently updated first, as far back as
// within (0 for any) and at most maxConflictPulls of them.
func openPullsOn(ctx context.Context, get getJSON, repo, base string, within time.Duration, now time.Time) ([]int, error) {
	var out []int
	for page := 1; len(out) < maxConflictPulls; page++ {
		var prs []ghConflictPull
		path := fmt.Sprintf("/repos/%s/pulls?state=open&base=%s&sort=updated&direction=desc&per_page=100&page=%d",
			repo, url.QueryEscape(base), page)
		if err := get(ctx, path, &prs); err != nil {
			return nil, err
		}
		for _, p := range prs {
			if within > 0 && now.Sub(p.updated()) > within {
				// Newest first: every one after this is older still.
				return out, nil
			}
			if p.Number > 0 {
				out = append(out, p.Number)
			}
			if len(out) == maxConflictPulls {
				return out, nil
			}
		}
		if len(prs) < 100 {
			return out, nil
		}
	}
	return out, nil
}

// keepConflict keeps one pull request with conflicts for the routines that ask, and reports
// how many it was kept for.
func (s *Source) keepConflict(ctx context.Context, repo string, p ghConflictPull) int {
	d := conflictDelivery(repo, p, s.now())
	n, err := s.routines(ctx, d)
	if err != nil {
		s.logger.ErrorContext(ctx, "github: keeping a pull request's conflicts for routines failed",
			"repo", repo, "pr", p.Number, "error", err)
		return 0
	}
	return n
}

// conflictDelivery is a pull request with conflicts, kept for routines. Its id is the pull
// request and its head, so it is given to a routine once per head commit.
func conflictDelivery(repo string, p ghConflictPull, now time.Time) store.GitHubDelivery {
	ev := routineEvent{
		Source: "github", Type: "pull_request", Action: "conflicted",
		URL:       p.HTMLURL,
		CreatedAt: now.UTC().Format(time.RFC3339),
		pull:      p.Number, pullTitle: p.Title,
		// Nobody in particular made a pull request conflict: a routine's conditions on people
		// are asked about its author, as for a commit's checks.
		facts: store.GitHubEventFacts{
			Actor: p.User.Login, ActorBot: isBot(p.User),
			Pull: true, Base: p.Base.Ref, Draft: p.Draft,
			Opened: parseGitHubTime(p.CreatedAt), Updated: p.updated(),
		},
	}
	if p.User.ID != 0 {
		ev.facts.ActorID = fmt.Sprint(p.User.ID)
	}
	if ev.URL == "" {
		owner, name, _ := strings.Cut(repo, "/")
		ev.URL = PRURL(owner, name, p.Number)
	}
	ev.Data = map[string]any{
		"repo": repo, "number": p.Number, "title": clip(p.Title, 300),
		"author": p.User.Login, "author_id": p.User.ID, "draft": p.Draft,
		"head_branch": p.Head.Ref, "head_sha": p.Head.SHA,
		"base_branch": p.Base.Ref, "base_sha": p.Base.SHA,
		"mergeable_state": p.MergeableState,
		"opened_at":       p.CreatedAt, "updated_at": p.UpdatedAt,
	}
	payload, _ := json.Marshal(ev)
	return store.GitHubDelivery{
		DeliveryID:   fmt.Sprintf("conflict:%s#%d@%s", strings.ToLower(repo), p.Number, p.Head.SHA),
		Events:       []string{store.GitHubConflictEvent},
		Repo:         repo,
		Payload:      payload,
		ReceivedAt:   now.UTC(),
		Facts:        ev.facts,
		SubjectKey:   store.GitHubPullSubject(repo, p.Number),
		SubjectTitle: ChatTitle(p.Number, p.Title),
	}
}

// parseGitHubTime reads a timestamp as GitHub writes one, zero when it is not one.
func parseGitHubTime(s string) time.Time {
	t, err := time.Parse(time.RFC3339, strings.TrimSpace(s))
	if err != nil {
		return time.Time{}
	}
	return t.UTC()
}
