package store

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// The conditions a routine on GitHub events puts on whose events it is given and about which
// pull requests (docs/agent.md, "On a GitHub event"). They are the GitHub App's triggers for its
// review, made a routine's own: the review that once started whenever a pull request opened is
// now a routine, and every routine on GitHub events may say the same things. An event they turn
// away is never kept for the routine, so it costs no run.

// Limits on a routine's GitHub conditions, as the App's triggers have.
const (
	MaxFilterPeople  = 200
	MaxFilterBranch  = 50
	maxBranchPattern = 200
	// MaxFilterCommands is how many words one routine's command event may answer to.
	MaxFilterCommands = 20
	// MaxRecentDays bounds a routine's RecentDays: a year is "any age" in all but name.
	MaxRecentDays = 365
)

// What a routine's RecentDays measures a pull request's age by.
const (
	// RecentByOpened is when the pull request was created. Nothing anybody does to it later
	// moves it, so a pull request leaves the window when its days are up.
	RecentByOpened = "opened"
	// RecentByUpdated is its last activity on GitHub: a push, a comment, a label, a review —
	// the App's own included, so a routine that pushes to it keeps it in the window.
	RecentByUpdated = "updated"
)

// GitHubCommandEvent is a comment on a pull request that asks the App for something by a
// command: a line that starts `/<word>` or `@<app> <word>`. A routine on it names the words
// it answers to in its Commands.
const GitHubCommandEvent = "pull_request.command"

// RoutineGitHubFilters are a routine's conditions on GitHub events. The zero value turns
// nothing away.
type RoutineGitHubFilters struct {
	// AllowedPeople are the only GitHub logins whose events count; empty is anyone. An event
	// whose actor is not known does not count while there is anyone in it.
	AllowedPeople []string `json:"allowed_people,omitempty"`
	// IgnoredPeople never count, whatever else matches.
	IgnoredPeople []string `json:"ignored_people,omitempty"`
	// IgnoreBots drops an event a bot account set off.
	IgnoreBots bool `json:"ignore_bots,omitempty"`
	// ExcludedBranches are patterns (CompileBranchPattern) for base branches whose pull
	// requests' events do not count. An event about a pull request whose base is not known
	// does not count while there are any.
	ExcludedBranches []string `json:"excluded_branches,omitempty"`
	// SkipDrafts drops an event about a draft pull request. Marking it ready is its own event.
	// A command on a draft is not dropped: somebody asked.
	SkipDrafts bool `json:"skip_drafts,omitempty"`
	// Commands are the words a GitHubCommandEvent answers to, lowercase and without the slash:
	// "review" is `/review` and `@<app> review`. They say nothing about any other event.
	Commands []string `json:"commands,omitempty"`
	// PodiumPeopleOnly counts an event only when whoever set it off has connected that GitHub
	// account to Podium. An event whose actor is not known does not count.
	PodiumPeopleOnly bool `json:"podium_people_only,omitempty"`
	// RecentDays counts an event about a pull request only when the pull request was opened,
	// or updated, within that many days, as RecentBy says; 0 is any age. An event that does not
	// say when (a workflow run, a check suite) does not count while it is set.
	RecentDays int `json:"recent_days,omitempty"`
	// RecentBy is RecentByOpened or RecentByUpdated; "" is opened.
	RecentBy string `json:"recent_by,omitempty"`
}

// IsZero reports whether f turns nothing away.
func (f RoutineGitHubFilters) IsZero() bool {
	return len(f.AllowedPeople) == 0 && len(f.IgnoredPeople) == 0 && !f.IgnoreBots &&
		len(f.ExcludedBranches) == 0 && !f.SkipDrafts && len(f.Commands) == 0 && !f.PodiumPeopleOnly &&
		f.RecentDays == 0
}

// RecentWindow is how far back a pull request may have been opened or updated and still count,
// 0 for any age.
func (f RoutineGitHubFilters) RecentWindow() time.Duration {
	return time.Duration(f.RecentDays) * 24 * time.Hour
}

// GitHubEventFacts are what a delivery says about who set it off and which pull request it
// is about, as a routine's conditions read them.
type GitHubEventFacts struct {
	// Actor is the login that set the event off: who opened, pushed or reviewed, or the author
	// of the pull request a commit's checks are about. "" when it is not known.
	Actor string
	// ActorBot is whether Actor is a bot account.
	ActorBot bool
	// ActorID is Actor's numeric GitHub id, "" when not known, and ActorInPodium whether it is
	// an account somebody connected to Podium. The store answers ActorInPodium, and only for a
	// delivery a routine with PodiumPeopleOnly is asked about.
	ActorID       string
	ActorInPodium bool
	// Command is whether the event is a GitHubCommandEvent, and Commands the words it asked
	// with, lowercase.
	Command  bool
	Commands []string
	// Pull is whether the event is about a pull request; Base is its base branch, "" when not
	// known, and Draft whether it is a draft.
	Pull  bool
	Base  string
	Draft bool
	// Opened and Updated are when the pull request was created and last active on GitHub,
	// zero when the event does not say.
	Opened  time.Time
	Updated time.Time
}

// Admits reports whether an event with these facts counts for a routine with conditions f,
// and why not when it does not.
func (f RoutineGitHubFilters) Admits(e GitHubEventFacts) (bool, string) {
	return f.AdmitsAt(e, time.Now())
}

// AdmitsAt is Admits with now for the pull request's age.
func (f RoutineGitHubFilters) AdmitsAt(e GitHubEventFacts, now time.Time) (bool, string) {
	actor := normalizeLogin(e.Actor)
	if f.IgnoreBots && (e.ActorBot || strings.HasSuffix(actor, "[bot]")) {
		return false, "bot account"
	}
	if actor != "" && containsLogin(f.IgnoredPeople, actor) {
		return false, "ignored person"
	}
	if len(f.AllowedPeople) > 0 && (actor == "" || !containsLogin(f.AllowedPeople, actor)) {
		return false, "person not allowed"
	}
	if f.PodiumPeopleOnly && !e.ActorInPodium {
		return false, "not in podium"
	}
	if e.Command && !slices.ContainsFunc(e.Commands, func(c string) bool { return slices.Contains(f.Commands, c) }) {
		return false, "another command"
	}
	if !e.Pull {
		return true, ""
	}
	// A command is asked for on purpose, on a draft too: skipping drafts is for what happens
	// to a pull request by itself.
	if f.SkipDrafts && e.Draft && !e.Command {
		return false, "draft"
	}
	if len(f.ExcludedBranches) > 0 {
		if e.Base == "" {
			return false, "base branch unknown"
		}
		for _, p := range f.ExcludedBranches {
			if re, err := CompileBranchPattern(p); err == nil && re.MatchString(e.Base) {
				return false, "excluded branch"
			}
		}
	}
	if f.RecentDays > 0 {
		at := e.Opened
		if f.RecentBy == RecentByUpdated {
			at = e.Updated
		}
		if at.IsZero() {
			return false, "pull request age unknown"
		}
		if now.Sub(at) > f.RecentWindow() {
			return false, "older pull request"
		}
	}
	return true, ""
}

// NormalizeGitHubFilters trims and dedupes f's lists and refuses what an event could never
// match: a login GitHub would not issue, a branch pattern that does not compile.
func NormalizeGitHubFilters(f RoutineGitHubFilters) (RoutineGitHubFilters, error) {
	var err error
	if f.AllowedPeople, err = NormalizeLogins("allowed people", f.AllowedPeople); err != nil {
		return RoutineGitHubFilters{}, fmt.Errorf("%w: %v", ErrInvalidRoutine, err)
	}
	if f.IgnoredPeople, err = NormalizeLogins("ignored people", f.IgnoredPeople); err != nil {
		return RoutineGitHubFilters{}, fmt.Errorf("%w: %v", ErrInvalidRoutine, err)
	}
	if f.ExcludedBranches, err = NormalizeBranchPatterns(f.ExcludedBranches); err != nil {
		return RoutineGitHubFilters{}, fmt.Errorf("%w: %v", ErrInvalidRoutine, err)
	}
	if f.Commands, err = NormalizeCommands(f.Commands); err != nil {
		return RoutineGitHubFilters{}, fmt.Errorf("%w: %v", ErrInvalidRoutine, err)
	}
	if f.RecentDays < 0 || f.RecentDays > MaxRecentDays {
		return RoutineGitHubFilters{}, fmt.Errorf("%w: a pull request's age is counted in days, from 1 to %d, or 0 for any age",
			ErrInvalidRoutine, MaxRecentDays)
	}
	switch f.RecentBy = strings.ToLower(strings.TrimSpace(f.RecentBy)); {
	case f.RecentDays == 0:
		f.RecentBy = ""
	case f.RecentBy == "":
		f.RecentBy = RecentByOpened
	case f.RecentBy != RecentByOpened && f.RecentBy != RecentByUpdated:
		return RoutineGitHubFilters{}, fmt.Errorf("%w: a pull request's age is counted from when it was %q or %q, not %q",
			ErrInvalidRoutine, RecentByOpened, RecentByUpdated, f.RecentBy)
	}
	return f, nil
}

// commandRe is a command's word: what follows the slash, or the App's mention and a space.
var commandRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,38}$`)

// NormalizeCommands trims, lowercases, dedupes and checks a routine's command words. A
// leading slash is the way a command is written, so it is accepted and dropped.
func NormalizeCommands(in []string) ([]string, error) {
	if len(in) > MaxFilterCommands {
		return nil, fmt.Errorf("a routine answers to at most %d commands", MaxFilterCommands)
	}
	var out []string
	for _, c := range in {
		c = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(c), "/"))
		if c == "" || slices.Contains(out, c) {
			continue
		}
		if !commandRe.MatchString(c) {
			return nil, fmt.Errorf("/%s is not a command: a command is one word of letters, digits, - and _", c)
		}
		out = append(out, c)
	}
	return out, nil
}

// githubFiltersJSON is f as routines.github_filters holds it.
func githubFiltersJSON(f RoutineGitHubFilters) []byte {
	raw, err := json.Marshal(f)
	if err != nil {
		return []byte("{}")
	}
	return raw
}

// githubFiltersFrom reads routines.github_filters. A value that does not read is no
// conditions; nothing writes one.
func githubFiltersFrom(raw []byte) RoutineGitHubFilters {
	var f RoutineGitHubFilters
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &f)
	}
	return f
}

// loginRe is a GitHub login, with the [bot] suffix an App's account carries.
var loginRe = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$`)

// NormalizeLogins trims, dedupes and checks a list of GitHub logins; what names the list in
// an error.
func NormalizeLogins(what string, in []string) ([]string, error) {
	if len(in) > MaxFilterPeople {
		return nil, fmt.Errorf("the %s list holds at most %d logins", what, MaxFilterPeople)
	}
	seen := map[string]bool{}
	var out []string
	for _, l := range in {
		l = strings.TrimPrefix(strings.TrimSpace(l), "@")
		if l == "" {
			continue
		}
		if !loginRe.MatchString(l) {
			return nil, fmt.Errorf("%q in %s is not a GitHub login", l, what)
		}
		k := strings.ToLower(l)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, l)
	}
	return out, nil
}

// NormalizeBranchPatterns trims, dedupes and compiles a list of branch patterns.
func NormalizeBranchPatterns(in []string) ([]string, error) {
	if len(in) > MaxFilterBranch {
		return nil, fmt.Errorf("there can be at most %d excluded branches", MaxFilterBranch)
	}
	seen := map[string]bool{}
	var out []string
	for _, b := range in {
		b = strings.TrimSpace(b)
		if b == "" || seen[b] {
			continue
		}
		if utf8.RuneCountInString(b) > maxBranchPattern {
			return nil, fmt.Errorf("the branch pattern %q is longer than %d characters", b, maxBranchPattern)
		}
		if _, err := CompileBranchPattern(b); err != nil {
			return nil, err
		}
		seen[b] = true
		out = append(out, b)
	}
	return out, nil
}

// CompileBranchPattern turns a branch pattern into a regexp over the whole branch name.
// A pattern between slashes, /like this/, is a regular expression and may match any part
// of the name unless it anchors itself. Anything else is a glob, as GitHub Actions reads
// one: * is any run of characters but /, ** is any run at all, ? is one character but /.
// Both are case sensitive, as branch names are.
func CompileBranchPattern(p string) (*regexp.Regexp, error) {
	if len(p) >= 2 && strings.HasPrefix(p, "/") && strings.HasSuffix(p, "/") {
		re, err := regexp.Compile(p[1 : len(p)-1])
		if err != nil {
			return nil, fmt.Errorf("the branch pattern %q is not a regular expression: %w", p, err)
		}
		return re, nil
	}
	var b strings.Builder
	b.WriteString("^")
	// By rune, not by byte: a byte of a multi-byte character quoted on its own is another
	// character, and feat/café would never match itself.
	runes := []rune(p)
	for i := 0; i < len(runes); i++ {
		switch c := runes[i]; c {
		case '*':
			if i+1 < len(runes) && runes[i+1] == '*' {
				b.WriteString(".*")
				i++
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	b.WriteString("$")
	return regexp.Compile(b.String())
}

func containsLogin(list []string, login string) bool {
	login = normalizeLogin(login)
	if login == "" {
		return false
	}
	for _, l := range list {
		if normalizeLogin(l) == login {
			return true
		}
	}
	return false
}

func normalizeLogin(login string) string {
	return strings.ToLower(strings.TrimPrefix(strings.TrimSpace(login), "@"))
}
