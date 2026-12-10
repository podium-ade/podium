package store

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// command is a comment asking with words.
func command(words ...string) GitHubEventFacts {
	return GitHubEventFacts{Actor: "a", Pull: true, Base: "main", Command: true, Commands: words}
}

func TestARoutinesGitHubConditionsTurnEventsAway(t *testing.T) {
	pr := func(actor, base string) GitHubEventFacts {
		return GitHubEventFacts{Actor: actor, Pull: true, Base: base}
	}
	for name, tc := range map[string]struct {
		f    RoutineGitHubFilters
		e    GitHubEventFacts
		want string // "" admits
	}{
		"nothing turns nothing away":           {RoutineGitHubFilters{}, GitHubEventFacts{}, ""},
		"an allowed person":                    {RoutineGitHubFilters{AllowedPeople: []string{"Alice"}}, pr("@alice", "main"), ""},
		"anybody else":                         {RoutineGitHubFilters{AllowedPeople: []string{"alice"}}, pr("bob", "main"), "person not allowed"},
		"nobody known, while some are allowed": {RoutineGitHubFilters{AllowedPeople: []string{"alice"}}, pr("", "main"), "person not allowed"},
		"an ignored person":                    {RoutineGitHubFilters{IgnoredPeople: []string{"bob"}}, pr("Bob", "main"), "ignored person"},
		"ignored wins over allowed": {
			RoutineGitHubFilters{AllowedPeople: []string{"bob"}, IgnoredPeople: []string{"bob"}}, pr("bob", "main"), "ignored person",
		},
		"a bot":                {RoutineGitHubFilters{IgnoreBots: true}, GitHubEventFacts{Actor: "renovate", ActorBot: true}, "bot account"},
		"an App's account":     {RoutineGitHubFilters{IgnoreBots: true}, GitHubEventFacts{Actor: "dependabot[bot]"}, "bot account"},
		"a draft":              {RoutineGitHubFilters{SkipDrafts: true}, GitHubEventFacts{Pull: true, Draft: true}, "draft"},
		"a draft, not skipped": {RoutineGitHubFilters{}, GitHubEventFacts{Pull: true, Draft: true}, ""},
		"an excluded base":     {RoutineGitHubFilters{ExcludedBranches: []string{"release/*"}}, pr("a", "release/1"), "excluded branch"},
		"a glob stays in its segment": {
			RoutineGitHubFilters{ExcludedBranches: []string{"release/*"}}, pr("a", "release/1/hotfix"), "",
		},
		"a regular expression": {RoutineGitHubFilters{ExcludedBranches: []string{"/^hotfix-/"}}, pr("a", "hotfix-12"), "excluded branch"},
		"an unknown base, while branches are excluded": {
			RoutineGitHubFilters{ExcludedBranches: []string{"main"}}, pr("a", ""), "base branch unknown",
		},
		"no pull request, no branch to exclude": {
			RoutineGitHubFilters{ExcludedBranches: []string{"main"}, SkipDrafts: true}, GitHubEventFacts{Actor: "a"}, "",
		},
		"a command it answers": {
			RoutineGitHubFilters{Commands: []string{"review"}}, command("deploy", "review"), "",
		},
		"another command":                         {RoutineGitHubFilters{Commands: []string{"review"}}, command("deploy"), "another command"},
		"a command, by a routine that names none": {RoutineGitHubFilters{}, command("review"), "another command"},
		"commands say nothing about other events": {
			RoutineGitHubFilters{Commands: []string{"review"}}, pr("a", "main"), "",
		},
		"a command on a draft is asked on purpose": {
			RoutineGitHubFilters{Commands: []string{"review"}, SkipDrafts: true},
			GitHubEventFacts{Pull: true, Draft: true, Command: true, Commands: []string{"review"}}, "",
		},
		"somebody in Podium":     {RoutineGitHubFilters{PodiumPeopleOnly: true}, GitHubEventFacts{Actor: "a", ActorInPodium: true}, ""},
		"somebody outside it":    {RoutineGitHubFilters{PodiumPeopleOnly: true}, GitHubEventFacts{Actor: "a"}, "not in podium"},
		"in Podium is not asked": {RoutineGitHubFilters{}, GitHubEventFacts{Actor: "a"}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			ok, why := tc.f.Admits(tc.e)
			assert.Equal(t, tc.want == "", ok)
			assert.Equal(t, tc.want, why)
		})
	}
}

func TestARoutinesPlaybookAndConditionsAreChecked(t *testing.T) {
	github := RoutineDraft{
		Name: "Review", Kind: RoutineKindGitHub, Events: []string{"pull_request.opened"}, Timezone: "UTC",
		Instruction: "Review it.", Playbook: " " + RoutineReviewPlaybook + " ",
		GitHubFilters: RoutineGitHubFilters{AllowedPeople: []string{"@alice", "Alice", " bob "}, ExcludedBranches: []string{" main ", "main"}},
	}
	d, err := PrepareRoutine(github)
	require.NoError(t, err)
	assert.Equal(t, RoutineReviewPlaybook, d.Playbook)
	assert.Equal(t, []string{"alice", "bob"}, d.GitHubFilters.AllowedPeople)
	assert.Equal(t, []string{"main"}, d.GitHubFilters.ExcludedBranches)

	bad := github
	bad.GitHubFilters = RoutineGitHubFilters{IgnoredPeople: []string{"not a login"}}
	_, err = PrepareRoutine(bad)
	require.ErrorIs(t, err, ErrInvalidRoutine)
	bad.GitHubFilters = RoutineGitHubFilters{ExcludedBranches: []string{"/(/"}}
	_, err = PrepareRoutine(bad)
	require.ErrorIs(t, err, ErrInvalidRoutine)

	asked := github
	asked.Events = []string{"pull_request.opened", GitHubCommandEvent}
	asked.GitHubFilters = RoutineGitHubFilters{}
	_, err = PrepareRoutine(asked)
	require.ErrorIs(t, err, ErrInvalidRoutine, "a routine on a command says which")
	asked.GitHubFilters.Commands = []string{" /Review ", "review", "ship-it"}
	d, err = PrepareRoutine(asked)
	require.NoError(t, err)
	assert.Equal(t, []string{"review", "ship-it"}, d.GitHubFilters.Commands, "the slash is how it is written, not part of it")
	asked.GitHubFilters.Commands = []string{"/review this"}
	_, err = PrepareRoutine(asked)
	require.ErrorIs(t, err, ErrInvalidRoutine, "a command is one word")

	schedule := RoutineDraft{
		Name: "Digest", Schedule: "0 9 * * *", Timezone: "UTC", Instruction: "Sum up.",
		NextRunAt: time.Now().Add(time.Hour), Playbook: "triage",
	}
	d, err = PrepareRoutine(schedule)
	require.NoError(t, err, "any routine may start a playbook")
	assert.Equal(t, "triage", d.Playbook)
	schedule.Playbook = RoutineReviewPlaybook
	_, err = PrepareRoutine(schedule)
	require.ErrorIs(t, err, ErrInvalidRoutine, "only a routine on GitHub events knows a pull request's repository")
	schedule.Playbook = ""
	schedule.GitHubFilters = RoutineGitHubFilters{SkipDrafts: true}
	_, err = PrepareRoutine(schedule)
	require.ErrorIs(t, err, ErrInvalidRoutine, "conditions are a routine on GitHub events'")
}

func TestAStoredConditionReadsBack(t *testing.T) {
	f := RoutineGitHubFilters{AllowedPeople: []string{"alice"}, IgnoreBots: true, SkipDrafts: true,
		Commands: []string{"review"}, PodiumPeopleOnly: true}
	assert.Equal(t, f, githubFiltersFrom(githubFiltersJSON(f)))
	assert.Equal(t, `{}`, string(githubFiltersJSON(RoutineGitHubFilters{})))
	assert.True(t, githubFiltersFrom(nil).IsZero())
	assert.True(t, githubFiltersFrom([]byte("not json")).IsZero())
}

func TestBranchPatterns(t *testing.T) {
	cases := []struct {
		pattern, branch string
		want            bool
	}{
		{"dev", "dev", true},
		{"dev", "develop", false},
		{"dev", "Dev", false},
		{"feature/*", "feature/login", true},
		{"feature/*", "feature/login/ui", false},
		{"feature/**", "feature/login/ui", true},
		{"feature/*", "feature", false},
		{"release-?", "release-1", true},
		{"release-?", "release-10", false},
		{"v1.0", "v1x0", false},
		{"/^release-\\d+$/", "release-42", true},
		{"/^release-\\d+$/", "release-x", false},
		{"/hotfix/", "team/hotfix-1", true},
		// A character of more than one byte is one character, in a name and to ?.
		{"feat/café", "feat/café", true},
		{"feat/caf?", "feat/café", true},
		{"feat/caf?", "feat/cafx", true},
		{"rel/日本*", "rel/日本-2", true},
		{"rel/日本*", "rel/日本/2", false},
	}
	for _, tc := range cases {
		re, err := CompileBranchPattern(tc.pattern)
		require.NoError(t, err, tc.pattern)
		assert.Equal(t, tc.want, re.MatchString(tc.branch), "%s against %s", tc.pattern, tc.branch)
	}
}

func TestAPullRequestsAgeIsCountedFromWhenItWasOpenedOrUpdated(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	fourDays := 4 * 24 * time.Hour
	opened := GitHubEventFacts{Pull: true, Opened: now.Add(-6 * 24 * time.Hour), Updated: now.Add(-time.Hour)}
	for name, tc := range map[string]struct {
		f    RoutineGitHubFilters
		e    GitHubEventFacts
		want string
	}{
		"any age":                     {RoutineGitHubFilters{}, opened, ""},
		"opened too long ago":         {RoutineGitHubFilters{RecentDays: 4, RecentBy: RecentByOpened}, opened, "older pull request"},
		"opened is the default":       {RoutineGitHubFilters{RecentDays: 4}, opened, "older pull request"},
		"updated within the window":   {RoutineGitHubFilters{RecentDays: 4, RecentBy: RecentByUpdated}, opened, ""},
		"opened within the window":    {RoutineGitHubFilters{RecentDays: 7}, opened, ""},
		"on the window's last minute": {RoutineGitHubFilters{RecentDays: 4}, GitHubEventFacts{Pull: true, Opened: now.Add(-fourDays)}, ""},
		"age not known":               {RoutineGitHubFilters{RecentDays: 4}, GitHubEventFacts{Pull: true}, "pull request age unknown"},
		"about no pull request":       {RoutineGitHubFilters{RecentDays: 4}, GitHubEventFacts{}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			ok, why := tc.f.AdmitsAt(tc.e, now)
			assert.Equal(t, tc.want == "", ok)
			assert.Equal(t, tc.want, why)
		})
	}
}

func TestAPullRequestsAgeConditionIsChecked(t *testing.T) {
	f, err := NormalizeGitHubFilters(RoutineGitHubFilters{RecentDays: 4})
	require.NoError(t, err)
	assert.Equal(t, RecentByOpened, f.RecentBy, "counted from when it was opened unless it says otherwise")
	f, err = NormalizeGitHubFilters(RoutineGitHubFilters{RecentDays: 4, RecentBy: " Updated "})
	require.NoError(t, err)
	assert.Equal(t, RecentByUpdated, f.RecentBy)
	f, err = NormalizeGitHubFilters(RoutineGitHubFilters{RecentBy: RecentByUpdated})
	require.NoError(t, err)
	assert.True(t, f.IsZero(), "no age, nothing to count it from")
	for _, bad := range []RoutineGitHubFilters{
		{RecentDays: -1}, {RecentDays: MaxRecentDays + 1}, {RecentDays: 4, RecentBy: "merged"},
	} {
		_, err := NormalizeGitHubFilters(bad)
		require.ErrorIs(t, err, ErrInvalidRoutine, "%+v", bad)
	}
	assert.Equal(t, 4*24*time.Hour, RoutineGitHubFilters{RecentDays: 4}.RecentWindow())
	assert.False(t, RoutineGitHubFilters{RecentDays: 4}.IsZero())
	kept := RoutineGitHubFilters{RecentDays: 4, RecentBy: RecentByUpdated}
	assert.Equal(t, kept, githubFiltersFrom(githubFiltersJSON(kept)))
}

func TestOnlyAPlaybookRunInEachConversationRunsSeveralAtOnce(t *testing.T) {
	fixer := RoutineDraft{
		Name: "Fix conflicts", Kind: RoutineKindGitHub, Events: []string{GitHubConflictEvent}, Timezone: "UTC",
		Instruction: "Resolve them.", Playbook: "conflict-fixer", ChatMode: RoutineChatModeSubject, ParallelRuns: 5,
	}
	d, err := PrepareRoutine(fixer)
	require.NoError(t, err)
	assert.Equal(t, 5, d.ParallelRuns)

	d, err = PrepareRoutine(RoutineDraft{Name: "Digest", Schedule: "0 9 * * *", Timezone: "UTC", Instruction: "Sum up.",
		NextRunAt: time.Now().Add(time.Hour)})
	require.NoError(t, err)
	assert.Equal(t, 1, d.ParallelRuns, "unset is one at a time")

	tooMany := fixer
	tooMany.ParallelRuns = MaxParallelRuns + 1
	_, err = PrepareRoutine(tooMany)
	require.ErrorIs(t, err, ErrInvalidRoutine)

	negative := fixer
	negative.ParallelRuns = -5
	_, err = PrepareRoutine(negative)
	require.ErrorIs(t, err, ErrInvalidRoutine, "refused, as a negative age is, rather than read as one")

	assistant := fixer
	assistant.Playbook = ""
	_, err = PrepareRoutine(assistant)
	require.ErrorIs(t, err, ErrInvalidRoutine, "an assistant's runs share the routine's state")

	ownChat := fixer
	ownChat.ChatMode = RoutineChatModeRoutine
	_, err = PrepareRoutine(ownChat)
	require.ErrorIs(t, err, ErrInvalidRoutine, "one chat holds one run at a time")

	r := Routine{Kind: RoutineKindGitHub, ChatMode: RoutineChatModeSubject, Playbook: "conflict-fixer", ParallelRuns: 5}
	assert.Equal(t, 5, r.RunsAtOnce())
	r.Playbook = ""
	assert.Equal(t, 1, r.RunsAtOnce(), "whatever was saved, an assistant's routine runs one at a time")
	r.Playbook, r.ChatMode = "conflict-fixer", RoutineChatModeRoutine
	assert.Equal(t, 1, r.RunsAtOnce())
	r.ChatMode, r.ParallelRuns = RoutineChatModeSubject, 0
	assert.Equal(t, 1, r.RunsAtOnce())
}

func TestPullRequestsWithConflictsAreAGitHubEvent(t *testing.T) {
	got, ok := CanonicalGitHubEvent("Pull_Request.Conflicted")
	require.True(t, ok)
	assert.Equal(t, GitHubConflictEvent, got)
	assert.Equal(t, "pull request has conflicts", RoutineEventLabel(GitHubConflictEvent))
	assert.Equal(t, "On GitHub: pull request has conflicts (acme/api)",
		DescribeGitHubTrigger([]string{GitHubConflictEvent}, []string{"acme/api"}))
}
