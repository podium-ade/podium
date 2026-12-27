package linear

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/podium-ade/podium/internal/agent/conductor"
)

// What the source writes in Linear calls the product by the deployment's display name, and
// "Podium" only when it was never renamed.
func TestWhatLinearIsToldUsesTheDisplayName(t *testing.T) {
	ctx := context.Background()
	renamed := &Source{brand: func(context.Context) string { return " Acme AI " }, taskURL: func(string) string { return "" }}
	assert.Equal(t, "Acme AI", renamed.appName(ctx))
	assert.Equal(t, "Podium", (&Source{}).appName(ctx), "never renamed")
	assert.Equal(t, "Podium", (&Source{brand: func(context.Context) string { return "" }}).appName(ctx),
		"podium-server could not say")

	app := renamed.appName(ctx)
	for _, said := range []string{
		refusedText(app, ""),
		taskLinkLabel(app),
		delegatedLinkLabel(app, "fix", "task-aaaaaaaaaa"),
		withFooter(app, "Done.", "task-1"),
		renamed.fallbackLine(ctx, "shot.png", "task-1"),
		(&Source{brand: renamed.brand, taskURL: func(string) string { return "https://x.example/t" }}).
			fallbackLine(ctx, "shot.png", "task-1"),
	} {
		assert.Contains(t, said, "Acme AI")
		assert.NotContains(t, said, "Podium")
	}
	assert.Equal(t, "Done.\n\n_Acme AI task task-1_", withFooter(app, "Done.", "task-1"))
	content, _ := activityFor(app, conductor.Outbound{Type: conductor.OutFinal, Text: "Done.", TaskID: "task-1"})
	assert.Equal(t, "Done.\n\n_Acme AI task task-1_", content.Body)
	assert.Equal(t, "I can only help people who use Acme AI. Sign in to Acme AI with the "+
		"email you use in Linear, then ask me again.", refusedText(app, ""))
	assert.Equal(t, "I can only help people who use Acme AI. Sign in to Acme AI with the "+
		"email you use in Linear, then ask me again. https://ai.acme.example", refusedText(app, "https://ai.acme.example"))
}
