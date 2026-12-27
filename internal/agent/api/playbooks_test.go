package api

import (
	"context"
	"errors"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/profiles"
	agentv1 "github.com/podium-ade/podium/internal/proto/podium/agent/v1"
)

func TestListPlaybooksReportsTheAssistantAndWhatItCanDelegateTo(t *testing.T) {
	svc := NewAgentService(AgentServiceOptions{Profiles: profiles.NewLive(&profiles.Profile{
		Name:            "podium",
		DisplayName:     "Podium",
		Model:           "claude-opus-5",
		Effort:          "high",
		DefaultPlaybook: "general",
		Playbooks: map[string]profiles.Playbook{
			"general": {Name: "general", Image: "podium-agent-runtime:dev",
				SystemPrompt: "# The general playbook\n\nAnswer the question in the thread.\n"},
			// An image built FROM podium-agent-runtime: Podium ships one image and a
			// playbook needing more tools names one of your own.
			"analyst": {Name: "analyst", Image: "local/agent-warehouse:dev",
				SystemPrompt: "Answer questions about the data warehouse.\n",
				Agent:        "grok", Model: "grok-4.6"},
		},
	})})

	res, err := svc.ListPlaybooks(loginCtx("alice"), connect.NewRequest(&agentv1.ListPlaybooksRequest{}))
	require.NoError(t, err)

	// Who answers the conversation, resolved: profile.yaml's own triple, with the backend
	// filled in. This is what the composer shows as the thing it is about to override.
	a := res.Msg.GetAssistant()
	require.NotNil(t, a)
	assert.Equal(t, "Podium", a.GetDisplayName())
	assert.Equal(t, "claude", a.GetAgent())
	assert.Equal(t, "claude-opus-5", a.GetModel())
	assert.Equal(t, "high", a.GetEffort())

	// And what it may delegate to. Sorted by name, so the list is stable.
	require.Len(t, res.Msg.GetPlaybooks(), 2)
	assert.Equal(t, "analyst", res.Msg.GetPlaybooks()[0].GetName())
	assert.Equal(t, "local/agent-warehouse:dev", res.Msg.GetPlaybooks()[0].GetImage())
	assert.Equal(t, "Answer questions about the data warehouse.", res.Msg.GetPlaybooks()[0].GetHint())
	// A playbook's own model, which the assistant's does not change and is not changed by.
	assert.Equal(t, "grok-4.6", res.Msg.GetPlaybooks()[0].GetModel())

	assert.Equal(t, "general", res.Msg.GetPlaybooks()[1].GetName())
	assert.Equal(t, "claude-opus-5", res.Msg.GetPlaybooks()[1].GetModel(), "inherited from the profile")
	// The markdown heading is skipped: "# The general playbook" says less than the line under it.
	assert.Equal(t, "Answer the question in the thread.", res.Msg.GetPlaybooks()[1].GetHint())
}

func TestListPlaybooksWithNoProfileSaysSo(t *testing.T) {
	svc := NewAgentService(AgentServiceOptions{})
	_, err := svc.ListPlaybooks(loginCtx("alice"), connect.NewRequest(&agentv1.ListPlaybooksRequest{}))
	require.Error(t, err)
	assert.Equal(t, connect.CodeFailedPrecondition, connect.CodeOf(err))
}

func TestPromptHintIsOneCappedLine(t *testing.T) {
	assert.Empty(t, promptHint(""))
	assert.Empty(t, promptHint("# Only a heading\n\n## And another\n"))
	assert.Equal(t, "first line", promptHint("\n\n  first line  \nsecond line\n"))

	long := strings.Repeat("é", maxPlaybookHintChars+40)
	// Capped on a rune boundary: a hint cut mid-character renders as a replacement glyph.
	assert.Equal(t, strings.Repeat("é", maxPlaybookHintChars)+"…", promptHint(long))
}

// The playbook editor's flags survive a save and a read: one dropped on the way is a playbook
// that silently stops being what its file says.
func TestAPlaybooksDesktopFlagSurvivesTheEditor(t *testing.T) {
	pb, err := protoToPlaybook(&agentv1.PlaybookDefinition{
		Name: "desk", SystemPrompt: "work on the desktop", AllowedTools: []string{"read"}, Desktop: true,
	})
	require.NoError(t, err)
	require.True(t, pb.Desktop)
	require.True(t, playbookToProto(pb).GetDesktop())
	require.False(t, playbookToProto(profiles.Playbook{}).GetDesktop())
}

func TestAPlaybooksPersonalAccountsSurviveTheEditor(t *testing.T) {
	pb, err := protoToPlaybook(&agentv1.PlaybookDefinition{
		Name: "deploy", SystemPrompt: "deploy it", AllowedTools: []string{"read"}, PersonalAccounts: true,
	})
	require.NoError(t, err)
	require.True(t, pb.PersonalAccounts)
	require.True(t, playbookToProto(pb).GetPersonalAccounts())
	require.False(t, playbookToProto(profiles.Playbook{}).GetPersonalAccounts())
}

// A playbook's Linear rules survive the editor both ways, as its Slack channels do.
func TestAPlaybooksLinearRulesSurviveTheEditor(t *testing.T) {
	pb, err := protoToPlaybook(&agentv1.PlaybookDefinition{
		Name: "bugs", LinearTeams: []string{"ENG"}, LinearLabels: []string{"bug", "regression"},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"ENG"}, pb.LinearTeams)
	assert.Equal(t, []string{"bug", "regression"}, pb.LinearLabels)
	back := playbookToProto(pb)
	assert.Equal(t, []string{"ENG"}, back.GetLinearTeams())
	assert.Equal(t, []string{"bug", "regression"}, back.GetLinearLabels())
}

type fakeLinearDirectory struct {
	teams     []LinearTeam
	labels    []LinearLabel
	connected bool
	err       error
}

func (f fakeLinearDirectory) LinearCatalog(context.Context) ([]LinearTeam, []LinearLabel, bool, error) {
	return f.teams, f.labels, f.connected, f.err
}

// The pickers are filled from the running Linear app; with none, or when Linear cannot be
// asked, the response says so and the editor takes typed values.
func TestListLinearCatalog(t *testing.T) {
	ctx := t.Context()
	svc := NewAgentService(AgentServiceOptions{Linear: fakeLinearDirectory{
		teams:     []LinearTeam{{Key: "ENG", Name: "Engineering"}},
		labels:    []LinearLabel{{Name: "bug"}, {Name: "infra", TeamKey: "ENG"}},
		connected: true,
	}})
	res, err := svc.ListLinearCatalog(ctx, connect.NewRequest(&agentv1.ListLinearCatalogRequest{}))
	require.NoError(t, err)
	assert.True(t, res.Msg.GetLinearConnected())
	require.Len(t, res.Msg.GetTeams(), 1)
	assert.Equal(t, "ENG", res.Msg.GetTeams()[0].GetKey())
	require.Len(t, res.Msg.GetLabels(), 2)
	assert.Equal(t, "ENG", res.Msg.GetLabels()[1].GetTeamKey())

	res, err = NewAgentService(AgentServiceOptions{}).ListLinearCatalog(ctx, connect.NewRequest(&agentv1.ListLinearCatalogRequest{}))
	require.NoError(t, err)
	assert.False(t, res.Msg.GetLinearConnected())

	svc = NewAgentService(AgentServiceOptions{Linear: fakeLinearDirectory{connected: true, err: errors.New("boom")}})
	res, err = svc.ListLinearCatalog(ctx, connect.NewRequest(&agentv1.ListLinearCatalogRequest{}))
	require.NoError(t, err, "the editor works without the list")
	assert.True(t, res.Msg.GetLinearConnected())
	assert.Contains(t, res.Msg.GetError(), "boom")
}

// scoper is podium-server's answer as the conductor would hand it on: analyst is restricted,
// and only ada's roles include it.
type scoper struct{}

func (scoper) PlaybookScope(_ context.Context, login string) (conductor.PlaybookScope, error) {
	if login == "ada" {
		return conductor.NewPlaybookScope([]string{"analyst"}, []string{"analyst"}, nil), nil
	}
	return conductor.NewPlaybookScope([]string{"analyst"}, nil, nil), nil
}

func TestARestrictedPlaybookIsListedOnlyToItsRoles(t *testing.T) {
	svc := NewAgentService(AgentServiceOptions{Profiles: profiles.NewLive(&profiles.Profile{
		Name: "podium",
		Playbooks: map[string]profiles.Playbook{
			"general": {Name: "general"},
			"analyst": {Name: "analyst"},
		},
	})})
	svc.SetPlaybookScoper(scoper{})
	names := func(ctx context.Context) []string {
		res, err := svc.ListPlaybooks(ctx, connect.NewRequest(&agentv1.ListPlaybooksRequest{}))
		require.NoError(t, err)
		var out []string
		for _, p := range res.Msg.GetPlaybooks() {
			out = append(out, p.GetName())
		}
		return out
	}
	assert.Equal(t, []string{"general"}, names(loginCtx("bob")))
	assert.ElementsMatch(t, []string{"general", "analyst"}, names(loginCtx("ada")))
	assert.ElementsMatch(t, []string{"general", "analyst"}, names(context.WithValue(loginCtx("root"), infraKey{}, true)),
		"an admin sees every playbook")

	require.NoError(t, svc.mayEditPlaybook(loginCtx("bob"), "general"))
	err := svc.mayEditPlaybook(loginCtx("ada"), "analyst")
	assert.Equal(t, connect.CodePermissionDenied, connect.CodeOf(err), "using a restricted playbook is not changing it")
}
