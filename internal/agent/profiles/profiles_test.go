package profiles

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/pkg/spec"
)

// write builds a profile directory from a map of relative path to content.
func write(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		path := filepath.Join(dir, name)
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o750))
		require.NoError(t, os.WriteFile(path, []byte(body), 0o600))
	}
	return dir
}

const goodProfile = `name: podium
display_name: Podium
system_prompt: file:./prompts/profile.md
model: claude-opus-5
default_playbook: general
`

const goodPlaybook = `image: podium-agent-runtime:dev
system_prompt: answer the question
allowed_tools: [read, grep]
`

func base() map[string]string {
	return map[string]string{
		"profile.yaml":           goodProfile,
		"prompts/profile.md":     "you are Podium",
		"playbooks/general.yaml": goodPlaybook,
	}
}

func TestLoadReadsTheProfileAndItsPlaybooks(t *testing.T) {
	p, err := Load(write(t, base()))
	require.NoError(t, err)

	assert.Equal(t, "podium", p.Name)
	assert.Equal(t, "Podium", p.DisplayName)
	assert.Equal(t, "you are Podium", p.SystemPrompt, "a file: prompt is resolved at load")
	assert.Equal(t, "claude-opus-5", p.Model)
	assert.Equal(t, []string{"general"}, p.PlaybookNames())

	general := p.Playbooks["general"]
	assert.Equal(t, "general", general.Name, "the playbook's name comes from the file name")
	assert.Equal(t, 0, general.Priority, "a playbook that names no priority queues with everything else")
	assert.Equal(t, DefaultMaxTurns, general.MaxTurns)
	assert.Equal(t, 30*time.Minute, general.Timeout.Std())
	assert.Equal(t, "claude-opus-5", p.ModelFor(general), "a playbook with no model uses the profile's")
	assert.False(t, general.Interactive, "interactive is off unless the playbook asks for it")
}

func TestAPlaybookMayOptIntoInteractiveTurns(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = `image: alpine:3
system_prompt: answer
allowed_tools: [read]
interactive: true
`
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.True(t, p.Playbooks["general"].Interactive)
}

// A `file:` prompt is relative to the file that names it, which is not the same directory
// for profile.yaml and playbooks/general.yaml.
func TestAPlaybookSaysWhereItRunsAndOverridesProviders(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + `runs_on: boat
sandbox:
  boat: {type: large, template: ci-base, org: acme}
  modal: {runtime: vm, environment: staging}
`
	p, err := Load(write(t, files))
	require.NoError(t, err)
	pb := p.Playbooks["general"]
	assert.Equal(t, "boat", pb.RunsOn)
	assert.Equal(t, &PlaybookSandbox{
		Boat:  &spec.BoatSandbox{Type: "large", Template: "ci-base", Org: "acme"},
		Modal: &spec.ModalSandbox{Runtime: "vm", Environment: "staging"},
	}, pb.Sandbox)

	dir := t.TempDir()
	require.NoError(t, WritePlaybook(dir, pb))
	again, err := os.ReadFile(filepath.Join(dir, "playbooks", "general.yaml"))
	require.NoError(t, err)
	assert.Contains(t, string(again), "runs_on: boat")
	assert.Contains(t, string(again), "runtime: vm")
}

// personal_accounts is read from a playbook's file and written back by the editor, and a
// playbook without it writes nothing.
func TestPersonalAccountsRoundTripsThroughThePlaybooksFile(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = `image: alpine:3
system_prompt: deploy it
allowed_tools: [read]
personal_accounts: true
`
	p, err := Load(write(t, files))
	require.NoError(t, err)
	pb := p.Playbooks["general"]
	assert.True(t, pb.PersonalAccounts)

	dir := t.TempDir()
	require.NoError(t, WritePlaybook(dir, pb))
	again, err := os.ReadFile(filepath.Join(dir, "playbooks", "general.yaml"))
	require.NoError(t, err)
	assert.Contains(t, string(again), "personal_accounts: true")

	pb.PersonalAccounts = false
	require.NoError(t, WritePlaybook(dir, pb))
	again, err = os.ReadFile(filepath.Join(dir, "playbooks", "general.yaml"))
	require.NoError(t, err)
	assert.NotContains(t, string(again), "personal_accounts")
}

func TestAFilePromptIsRelativeToTheFileThatNamesIt(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = `image: alpine:3
system_prompt: file:../prompts/general.md
allowed_tools: [read]
`
	files["prompts/general.md"] = "answer it"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, "answer it", p.Playbooks["general"].SystemPrompt)
}

// A playbook's priority is read off its file, and negative is a legitimate thing to want: a
// two-hour dogfood run should wait behind whatever somebody is watching.
func TestAPlaybookCarriesItsQueuePriority(t *testing.T) {
	for _, priority := range []int{7, -5, MinPriority, MaxPriority} {
		files := base()
		files["playbooks/general.yaml"] = goodPlaybook + fmt.Sprintf("priority: %d\n", priority)
		p, err := Load(write(t, files))
		require.NoError(t, err)
		assert.Equal(t, priority, p.Playbooks["general"].Priority)
	}
}

func TestEveryLoadFailureNamesTheFile(t *testing.T) {
	tests := []struct {
		name  string
		files func(map[string]string)
		want  []string
	}{
		{"an unknown key", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "systemprompt: oops\n"
		}, []string{"playbooks/general.yaml", "systemprompt"}},
		{"empty allowed_tools", func(f map[string]string) {
			f["playbooks/general.yaml"] = "image: alpine:3\nsystem_prompt: x\nallowed_tools: []\n"
		}, []string{"playbooks/general.yaml", "allowed_tools"}},
		{"the reserved anthropic secret", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + `secrets:
  - {name: podium.agent.anthropic_api_key, target: env, key: ANTHROPIC_API_KEY}
`
		}, []string{"playbooks/general.yaml", "the conductor decides"}},
		{"a personal mcp token", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + `user_secrets:
  - {name: mcp.linear_token, target: env, key: LINEAR_TOKEN}
`
		}, []string{"playbooks/general.yaml", "mcp.linear_token"}},
		{"a person's model key", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + `user_secrets:
  - {name: model.anthropic.api_key, target: env, key: ANTHROPIC_API_KEY}
`
		}, []string{"playbooks/general.yaml", "model key"}},
		{"the brief env var", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "env: {PODIUM_AGENT_TURN: x}\n"
		}, []string{"playbooks/general.yaml", "PODIUM_AGENT_TURN"}},
		{"the anthropic env var", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "env: {ANTHROPIC_API_KEY: x}\n"
		}, []string{"playbooks/general.yaml", "ANTHROPIC_API_KEY"}},
		{"a docker playbook pointing DOCKER_HOST somewhere else", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "docker: true\nenv: {DOCKER_HOST: tcp://elsewhere:2375}\n"
		}, []string{"playbooks/general.yaml", "DOCKER_HOST"}},
		{"a desktop with a second browser", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "desktop: true\nbrowser: true\n"
		}, []string{"playbooks/general.yaml", "desktop and browser cannot both be true"}},
		{"a desktop exposing its own port name", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "desktop: true\nexpose: {ports: {desktop: {port: 3000}}}\n"
		}, []string{"playbooks/general.yaml", "expose.ports.desktop is the desktop's own port"}},
		{"a desktop exposing the desktop's port number", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "desktop: true\nexpose: {ports: {web: {port: 6901}}}\n"
		}, []string{"playbooks/general.yaml", "expose.ports.web uses port 6901"}},
		{"a desktop exposing the terminal's port name", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "desktop: true\nexpose: {ports: {terminal: {port: 3000}}}\n"
		}, []string{"playbooks/general.yaml", "expose.ports.terminal is the desktop's own port"}},
		{"a desktop exposing the terminal's port number", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "desktop: true\nexpose: {ports: {web: {port: 7681}}}\n"
		}, []string{"playbooks/general.yaml", "expose.ports.web uses port 7681, which is the desktop's terminal"}},
		{"a boat machine type boat does not have", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "sandbox: {boat: {type: huge}}\n"
		}, []string{"playbooks/general.yaml", "sandbox.boat.type"}},
		{"a runs_on that is a label", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "runs_on: sandbox.provider=boat\n"
		}, []string{"playbooks/general.yaml", "runs_on"}},
		{"a priority nothing could distinguish", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "priority: 5000\n"
		}, []string{"playbooks/general.yaml", "priority must be between -1000 and 1000"}},
		{"a missing prompt file", func(f map[string]string) {
			delete(f, "prompts/profile.md")
		}, []string{"profile.yaml", "system_prompt"}},
		{"an empty prompt file", func(f map[string]string) {
			f["prompts/profile.md"] = "   \n"
		}, []string{"profile.yaml", "is empty"}},
		{"no system prompt at all", func(f map[string]string) {
			f["playbooks/general.yaml"] = "image: alpine:3\nallowed_tools: [read]\n"
		}, []string{"playbooks/general.yaml", "system_prompt is required"}},
		{"a bad profile name", func(f map[string]string) {
			f["profile.yaml"] = `name: Podium
display_name: Podium
system_prompt: hi
model: claude-opus-5
default_playbook: general
`
		}, []string{"profile.yaml", "must match"}},
		{"two playbooks claiming one channel", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "slack_channels: [C1]\n"
			f["playbooks/coder.yaml"] = goodPlaybook + "slack_channels: [C1]\n"
		}, []string{"profile.yaml", "both claim slack channel C1"}},
		{"a playbook file name that is not a playbook name", func(f map[string]string) {
			f["playbooks/Coder.yaml"] = goodPlaybook
		}, []string{"Coder.yaml", "must match"}},
		{"a skill name the harness would refuse", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "skills: [Pr_Review]\n"
		}, []string{"playbooks/general.yaml", "skill name", "must match"}},
		{"the same skill twice", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook + "skills: [pr-review, pr-review]\n"
		}, []string{"playbooks/general.yaml", `skills names "pr-review" twice`}},
		{"more skills than the cap", func(f map[string]string) {
			f["playbooks/general.yaml"] = goodPlaybook +
				"skills: [a, b, c, d, e, f, g, h, i]\n"
		}, []string{"playbooks/general.yaml", "the limit is 8"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			files := base()
			tc.files(files)
			_, err := Load(write(t, files))
			require.Error(t, err)
			for _, want := range tc.want {
				assert.Contains(t, err.Error(), want)
			}
		})
	}
}

// A playbook's Agent Skills are an allow-list of names and nothing more: whether a name has
// a directory behind it is the conductor's business, not the profile loader's, so a profile
// loads on a machine with no skills directory at all.
func TestAPlaybookDeclaresSkillsByNameAndDefaultsToNone(t *testing.T) {
	p, err := Load(write(t, base()))
	require.NoError(t, err)
	assert.Empty(t, p.Playbooks["general"].Skills, "nothing is implicit")

	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + "skills: [pr-review, release-notes]\n"
	p, err = Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, []string{"pr-review", "release-notes"}, p.Playbooks["general"].Skills)
}

// Without the flag there is no attached daemon to collide with, so a playbook may point its
// turn at whatever engine it likes.
func TestAPlaybookWithoutDockerMaySetDockerHost(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + "env: {DOCKER_HOST: tcp://elsewhere:2375}\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, "tcp://elsewhere:2375", p.Playbooks["general"].Env["DOCKER_HOST"])
	assert.False(t, p.Playbooks["general"].Docker)
}

func TestAProfileWithNoPlaybooksLoads(t *testing.T) {
	p, err := Load(write(t, map[string]string{
		"profile.yaml":       goodProfile,
		"prompts/profile.md": "hi",
	}))
	require.NoError(t, err)
	assert.Empty(t, p.PlaybookNames())
	assert.Equal(t, "general", p.DefaultPlaybook, "the file's default is kept; Select treats a missing name as no playbook")

	sel := p.Select(Routing{Channel: "C1", Text: "hello"})
	assert.Empty(t, sel.Playbook.Name)
}

func TestADanglingDefaultPlaybookStillLoads(t *testing.T) {
	files := base()
	files["profile.yaml"] = `name: podium
display_name: Podium
system_prompt: hi
model: claude-opus-5
default_playbook: coder
`
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, []string{"general"}, p.PlaybookNames())
	assert.Equal(t, "coder", p.DefaultPlaybook)
	assert.Empty(t, p.Select(Routing{Text: "hello"}).Playbook.Name)
}

// A profile directory written before the rename holds skills/ and no playbooks/. Loading it
// as "no playbooks here" would start a conductor that can do nothing at all, so the error
// names the rename and what to do about it.
func TestAProfileDirectoryStillHoldingSkillsIsRefusedByName(t *testing.T) {
	_, err := Load(write(t, map[string]string{
		"profile.yaml":        goodProfile,
		"prompts/profile.md":  "hi",
		"skills/general.yaml": goodPlaybook,
	}))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "holds skills/ and no playbooks/")
	assert.Contains(t, err.Error(), "now called a playbook")
	assert.Contains(t, err.Error(), "default_playbook")
}

// Both directories at once is a rename half done: playbooks/ is authoritative and the
// leftover skills/ is not read.
func TestAProfileDirectoryHoldingBothReadsPlaybooks(t *testing.T) {
	files := base()
	files["skills/leftover.yaml"] = goodPlaybook
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, []string{"general"}, p.PlaybookNames())
}

// The routing rules, in order, plus the one that must NOT be a rule.
func TestSelect(t *testing.T) {
	files := base()
	files["playbooks/coder.yaml"] = goodPlaybook + "slack_channels: [C-CODE]\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)

	t.Run("a /playbook prefix picks the playbook and is stripped", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C1", Text: "/coder fix it"})
		assert.Equal(t, "coder", sel.Playbook.Name)
		assert.Equal(t, "fix it", sel.Instruction)
		assert.True(t, sel.Explicit)
	})

	t.Run("a bare /playbook with no words still picks it", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C1", Text: "/coder"})
		assert.Equal(t, "coder", sel.Playbook.Name)
		assert.Empty(t, sel.Instruction)
	})

	// Somebody typing /shrug must not break the bot, and must not have their text eaten.
	t.Run("an unknown /name falls through with the text intact", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C1", Text: "/shrug hi"})
		assert.Empty(t, sel.Playbook.Name)
		assert.Equal(t, "/shrug hi", sel.Instruction)
		assert.False(t, sel.Explicit)
	})

	t.Run("a path is not a playbook selector", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C1", Text: "/etc/hosts is wrong"})
		assert.Empty(t, sel.Playbook.Name)
		assert.Equal(t, "/etc/hosts is wrong", sel.Instruction)
	})

	t.Run("a claimed channel beats the default", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C-CODE", Text: "please look"})
		assert.Equal(t, "coder", sel.Playbook.Name)
		assert.False(t, sel.Explicit, "a channel claim is routing, not somebody naming a playbook")
	})

	t.Run("a /playbook prefix beats a claimed channel", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C-CODE", Text: "/general what is this"})
		assert.Equal(t, "general", sel.Playbook.Name)
		assert.Equal(t, "what is this", sel.Instruction)
	})

	t.Run("a playbook the source knows beats everything", func(t *testing.T) {
		sel := p.Select(Routing{Playbook: "coder", Channel: "C1", Text: "/general hi"})
		assert.Equal(t, "coder", sel.Playbook.Name)
		assert.True(t, sel.Explicit)
		assert.Equal(t, "/general hi", sel.Instruction, "the source's choice leaves the text alone")
	})

	t.Run("nothing matches, so no playbook is selected", func(t *testing.T) {
		sel := p.Select(Routing{Channel: "C-OTHER", Text: "  hello  "})
		assert.Empty(t, sel.Playbook.Name)
		assert.Equal(t, "hello", sel.Instruction)
	})

	// A Linear agent session runs the linear: true playbook unless somebody named another.
	t.Run("nothing else picked one, so the source's default runs", func(t *testing.T) {
		sel := p.Select(Routing{Default: "coder", Text: "  look at this  "})
		assert.Equal(t, "coder", sel.Playbook.Name)
		assert.Equal(t, "look at this", sel.Instruction)
		assert.False(t, sel.Explicit, "a default is not somebody naming a playbook")
	})

	t.Run("a /playbook prefix beats the source's default", func(t *testing.T) {
		sel := p.Select(Routing{Default: "coder", Text: "/general what is this"})
		assert.Equal(t, "general", sel.Playbook.Name)
		assert.Equal(t, "what is this", sel.Instruction)
		assert.True(t, sel.Explicit)
	})

	t.Run("an unknown /name falls through to the source's default with the text intact", func(t *testing.T) {
		sel := p.Select(Routing{Default: "coder", Text: "/shrug hi"})
		assert.Equal(t, "coder", sel.Playbook.Name)
		assert.Equal(t, "/shrug hi", sel.Instruction)
		assert.False(t, sel.Explicit)
	})

	t.Run("a default that is not loaded selects nothing", func(t *testing.T) {
		sel := p.Select(Routing{Default: "gone", Text: "hello"})
		assert.Empty(t, sel.Playbook.Name)
	})
}

func TestPlaybookPrefixRE(t *testing.T) {
	for _, text := range []string{"/coder fix", "/coder\nfix", "/coder"} {
		assert.NotNil(t, PlaybookPrefixRE.FindStringSubmatch(text), "%q must match", text)
	}
	for _, text := range []string{"x /coder", "/Coder fix", "/coder/fix", "//coder", "/etc/hosts"} {
		assert.Nil(t, PlaybookPrefixRE.FindStringSubmatch(text), "%q must not match", text)
	}
}

// TestExactlyOnePlaybookMayTakeLinearTickets. Two is refused at load: a polled ticket and a
// delegated issue name no playbook, so there is nothing to disambiguate two claims with, and
// routing that resolved by map iteration order would be worse than a refusal.
func TestExactlyOnePlaybookMayTakeLinearTickets(t *testing.T) {
	files := base()
	files["playbooks/coder.yaml"] = goodPlaybook + "linear: true\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, "coder", p.LinearPlaybook())
	assert.True(t, p.Playbooks["coder"].Linear)
	assert.False(t, p.Playbooks["general"].Linear)

	files["playbooks/fixer.yaml"] = goodPlaybook + "linear: true\n"
	_, err = Load(write(t, files))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "coder")
	assert.Contains(t, err.Error(), "fixer")
	assert.Contains(t, err.Error(), "linear: true")
}

// TestNoPlaybookTakingLinearTicketsIsAllowed. A bot with no Linear at all is a supported
// deployment — most of them — so zero is not a load error. The Linear source is what
// refuses to start when a key is set and no playbook claims tickets, because that is where the
// key is known.
func TestExactlyOnePlaybookMayReviewPullRequests(t *testing.T) {
	files := base()
	files["playbooks/coder.yaml"] = goodPlaybook + "github: true\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, "coder", p.GitHubPlaybook())
	assert.True(t, p.Playbooks["coder"].GitHub)

	files["playbooks/fixer.yaml"] = goodPlaybook + "github: true\n"
	_, err = Load(write(t, files))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "github: true")
}

// A pull request offers the review playbook, and any other playbook only to a commenter
// with the role it names. Those share the pull request's one workspace with the review, so
// they share its first repository too.
func TestAPlaybookIsOfferedOnAPullRequestByRole(t *testing.T) {
	repo := "repos: [{name: api, url: https://github.com/acme/api.git, default_branch: main}]\n"
	files := base()
	files["playbooks/coder.yaml"] = goodPlaybook + "github: true\n" + repo
	files["playbooks/fixer.yaml"] = goodPlaybook + "github_requires: write\n" + repo
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, "write", p.Playbooks["fixer"].GitHubRequires)

	files["playbooks/fixer.yaml"] = goodPlaybook + "github_requires: owner\n" + repo
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, `github_requires "owner" must be one of read, triage, write, maintain, admin`)

	files["playbooks/fixer.yaml"] = goodPlaybook + "github_requires: write\n"
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, "same first repository")

	files["playbooks/fixer.yaml"] = goodPlaybook + "github_requires: write\n" + repo
	files["playbooks/coder.yaml"] = goodPlaybook + "github: true\ngithub_requires: read\n" + repo
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, "a review playbook is always offered")
}

// A playbook naming a repository in github_repos reviews that repository's pull requests;
// github: true is the fallback for every repository nobody names. One repository has one
// reviewer, and an entry has to be owner/name.
func TestAPlaybookReviewsTheRepositoriesItNames(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + "github: true\n"
	files["playbooks/api.yaml"] = goodPlaybook + "github_repos: [acme/api, https://github.com/Acme/Billing.git]\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, "api", p.GitHubPlaybookFor("acme/api"))
	assert.Equal(t, "api", p.GitHubPlaybookFor("ACME/billing"), "GitHub compares repositories without case")
	assert.Equal(t, "general", p.GitHubPlaybookFor("acme/web"))
	assert.Equal(t, "general", p.GitHubPlaybookFor(""))
	assert.True(t, p.Playbooks["api"].Reviews())
	assert.False(t, p.Playbooks["api"].GitHub)

	delete(files, "playbooks/general.yaml")
	p, err = Load(write(t, files))
	require.NoError(t, err)
	assert.Empty(t, p.GitHubPlaybookFor("acme/web"), "no fallback: a repository nobody names has no reviewer")

	files["playbooks/web.yaml"] = goodPlaybook + "github_repos: [acme/web, ACME/API]\n"
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, `playbooks "api" and "web" both review ACME/API`)

	delete(files, "playbooks/web.yaml")
	files["playbooks/api.yaml"] = goodPlaybook + "github_repos: [api]\n"
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, `github_repos entry "api" must be owner/name`)
}

// Each repository's reviewer gets the github_requires playbooks that share its first
// repository; one sharing no reviewer's first repository is offered nowhere, so it is refused.
func TestAGitHubMenuPlaybookMatchesSomeReviewer(t *testing.T) {
	api := "repos: [{name: api, url: https://github.com/acme/api.git, default_branch: main}]\n"
	web := "repos: [{name: web, url: https://github.com/acme/web.git, default_branch: main}]\n"
	ops := "repos: [{name: ops, url: https://github.com/acme/ops.git, default_branch: main}]\n"
	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + "github: true\n" + web
	files["playbooks/api.yaml"] = goodPlaybook + "github_repos: [acme/api]\n" + api
	files["playbooks/api-fixer.yaml"] = goodPlaybook + "github_requires: write\n" + api
	files["playbooks/web-fixer.yaml"] = goodPlaybook + "github_requires: write\n" + web
	_, err := Load(write(t, files))
	require.NoError(t, err)

	files["playbooks/ops-fixer.yaml"] = goodPlaybook + "github_requires: write\n" + ops
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, `playbook "ops-fixer": github_requires needs the same first repository`)

	delete(files, "playbooks/ops-fixer.yaml")
	files["playbooks/api.yaml"] = goodPlaybook + "github_repos: [acme/api]\ngithub_requires: read\n" + api
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, "a review playbook is always offered")
}

func TestGitHubRolesAreOrdered(t *testing.T) {
	assert.True(t, GitHubRoleAtLeast("admin", "write"))
	assert.True(t, GitHubRoleAtLeast("write", "write"))
	assert.False(t, GitHubRoleAtLeast("triage", "write"))
	assert.False(t, GitHubRoleAtLeast("", "read"), "no role is no role")
	assert.False(t, GitHubRoleAtLeast("admin", ""), "a playbook that names no role is not offered")
}

func TestNoPlaybookTakingLinearTicketsIsAllowed(t *testing.T) {
	p, err := Load(write(t, base()))
	require.NoError(t, err)
	assert.Empty(t, p.LinearPlaybook())
}

// TestASourceChosenPlaybookWinsOverEveryRoutingRule. It is how a Linear ticket reaches the
// coder playbook: the source names it and Select honours a non-empty playbook first, so neither a
// /prefix in the ticket's text nor a channel claim can redirect it.
func TestASourceChosenPlaybookWinsOverEveryRoutingRule(t *testing.T) {
	files := base()
	files["playbooks/coder.yaml"] = goodPlaybook + "linear: true\nslack_channels: [C999]\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)

	sel := p.Select(Routing{Playbook: "coder", Channel: "C999", Text: "/general please just answer"})
	assert.Equal(t, "coder", sel.Playbook.Name)
	assert.True(t, sel.Explicit)
	assert.Equal(t, "/general please just answer", sel.Instruction,
		"a ticket's text is not a command line: no prefix is stripped")
}

// TestTheAssistantComesFromTheProfileAndNotFromAPlaybook. A conversation is answered on the
// conductor's own host, so there is no image, no workspace and no playbook in that path: the
// prompt, the model and the skills are the profile's own.
func TestTheAssistantComesFromTheProfileAndNotFromAPlaybook(t *testing.T) {
	files := base()
	files["profile.yaml"] = goodProfile + "skills: [validate-pr]\nmax_turns: 12\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)

	a := p.Assistant()
	assert.Equal(t, []string{"validate-pr"}, a.Skills)
	assert.Equal(t, 12, a.MaxTurns)
	assert.Empty(t, a.MCPServers, "a profile that names no servers grants none")
}

func TestTheAssistantMayBeGrantedMCPServers(t *testing.T) {
	files := base()
	files["profile.yaml"] = goodProfile + "mcp_servers: [linear]\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, []string{"linear"}, p.Assistant().MCPServers)

	files["profile.yaml"] = goodProfile + "mcp_servers: [linear, linear]\n"
	_, err = Load(write(t, files))
	require.ErrorContains(t, err, `mcp_servers names "linear" twice`)
}

// TestTheAssistantHasNoTurnCapUnlessOneIsSet. The opposite of a playbook, on purpose: the
// assistant answers a conversation and delegates, so what is worth bounding is the container
// it starts. A cap firing mid-answer says "I ran out of turns" about a turn that had not
// failed, which is how a working delegation came to look like a failure.
func TestTheAssistantHasNoTurnCapUnlessOneIsSet(t *testing.T) {
	p, err := Load(write(t, base()))
	require.NoError(t, err)
	assert.Zero(t, p.Assistant().MaxTurns, "unset means no cap, not the playbook default")
	assert.Empty(t, p.Assistant().Skills, "a profile that names no skills gets none")

	// A playbook still gets one, because nobody is watching a task.
	assert.Equal(t, DefaultMaxTurns, p.Playbooks["general"].MaxTurns)
}

func TestTheAssistantsFieldsAreValidated(t *testing.T) {
	t.Run("a skill name the harness would refuse", func(t *testing.T) {
		files := base()
		files["profile.yaml"] = goodProfile + "skills: [\"Not A Name\"]\n"
		_, err := Load(write(t, files))
		require.ErrorContains(t, err, "skills")
	})

	t.Run("the same skill twice", func(t *testing.T) {
		files := base()
		files["profile.yaml"] = goodProfile + "skills: [validate-pr, validate-pr]\n"
		_, err := Load(write(t, files))
		require.ErrorContains(t, err, `names "validate-pr" twice`)
	})

	t.Run("a negative turn cap", func(t *testing.T) {
		files := base()
		files["profile.yaml"] = goodProfile + "max_turns: -1\n"
		_, err := Load(write(t, files))
		require.ErrorContains(t, err, "max_turns must be at least 1")
	})
}

// TestTheAssistantsModelIsTheProfilesAndTheOverrideStillMoves. There is no playbook to
// inherit from, so the profile's own triple is the starting point — and the composer's
// picker still moves the whole triple, exactly as it does for a task.
func TestTheAssistantsModelIsTheProfilesAndTheOverrideStillMoves(t *testing.T) {
	files := base()
	files["profile.yaml"] = goodProfile + "agent: claude\neffort: high\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)

	plain := p.ResolveAssistant(Override{})
	assert.Equal(t, "claude", plain.Agent)
	assert.Equal(t, "claude-opus-5", plain.Model)
	assert.Equal(t, "high", plain.Effort)

	// Picking a model picks its backend, which is the one rule shared with a task's.
	moved := p.ResolveAssistant(Override{Model: "grok-4.6"})
	assert.Equal(t, "grok", moved.Agent)
	assert.Equal(t, "grok-4.6", moved.Model)
}

// TestAPlaybooksModelNeverReachesTheAssistant. The two are separate on purpose: the podium
// playbook runs Grok at high effort, and that must not change who answers the chat.
func TestAPlaybooksModelNeverReachesTheAssistant(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + "agent: grok\nmodel: grok-4.6\neffort: high\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)

	assert.Equal(t, "grok-4.6", p.Resolve(p.Playbooks["general"], Override{}).Model)
	assert.Equal(t, "claude-opus-5", p.ResolveAssistant(Override{}).Model)
}

// A playbook's Linear rules load from its file, and an empty entry is refused as an empty
// slack_channels entry is.
func TestAPlaybookDeclaresLinearTeamsAndLabels(t *testing.T) {
	files := base()
	files["playbooks/general.yaml"] = goodPlaybook + "linear_teams: [ENG, OPS]\nlinear_labels: [bug]\n"
	p, err := Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, []string{"ENG", "OPS"}, p.Playbooks["general"].LinearTeams)
	assert.Equal(t, []string{"bug"}, p.Playbooks["general"].LinearLabels)

	for _, field := range []string{"linear_teams", "linear_labels"} {
		files := base()
		files["playbooks/general.yaml"] = goodPlaybook + field + ": [\" \"]\n"
		_, err := Load(write(t, files))
		require.Error(t, err)
		assert.Contains(t, err.Error(), field+" holds an empty entry")
	}

	// Two playbooks may name one team: the assistant resolves the overlap at run time.
	files = base()
	files["playbooks/general.yaml"] = goodPlaybook + "linear_teams: [ENG]\n"
	files["playbooks/coder.yaml"] = goodPlaybook + "linear_teams: [ENG]\n"
	p, err = Load(write(t, files))
	require.NoError(t, err)
	assert.Equal(t, []string{"coder", "general"}, p.LinearClaims("ENG", nil))
}

// What a playbook's Linear rules claim: the team when it names teams, AND one label when it
// names labels, both without case. A playbook naming neither claims nothing.
func TestClaimsLinear(t *testing.T) {
	tests := []struct {
		name   string
		pb     Playbook
		team   string
		labels []string
		want   bool
	}{
		{"no rules claim nothing", Playbook{}, "ENG", []string{"bug"}, false},
		{"the team", Playbook{LinearTeams: []string{"ENG"}}, "ENG", nil, true},
		{"the team without case", Playbook{LinearTeams: []string{"eng"}}, "ENG", nil, true},
		{"another team", Playbook{LinearTeams: []string{"OPS"}}, "ENG", []string{"bug"}, false},
		{"no team known", Playbook{LinearTeams: []string{"ENG"}}, "", nil, false},
		{"a label, any team", Playbook{LinearLabels: []string{"Bug"}}, "OPS", []string{"bug", "ui"}, true},
		{"no label of its", Playbook{LinearLabels: []string{"bug"}}, "OPS", []string{"ui"}, false},
		{"no labels at all", Playbook{LinearLabels: []string{"bug"}}, "OPS", nil, false},
		{"team and label", Playbook{LinearTeams: []string{"ENG"}, LinearLabels: []string{"bug"}}, "ENG", []string{"bug"}, true},
		{"team but not label", Playbook{LinearTeams: []string{"ENG"}, LinearLabels: []string{"bug"}}, "ENG", []string{"ui"}, false},
		{"label but not team", Playbook{LinearTeams: []string{"ENG"}, LinearLabels: []string{"bug"}}, "OPS", []string{"bug"}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, tc.pb.ClaimsLinear(tc.team, tc.labels))
		})
	}
}
