package conductor

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
)

func toolActivity(tool, input string) string {
	doc, _ := json.Marshal(map[string]string{"kind": "tool", "tool": tool, "status": "completed", "input": input})
	return string(doc)
}

// Podium's delegation tools are how the conductor splits the work between the assistant and
// a task. They are not steps of the work, so no source draws them.
func TestDelegationToolsAreNoStep(t *testing.T) {
	for _, tool := range []string{
		"podium_delegate", "podium_inject_delegation", "podium_list_delegations",
		"podium_get_delegation", "podium_check_delegation", "podium_cancel_delegation",
	} {
		_, ok := DescribeActivity(toolActivity(tool, `{"playbook":"coder","delegation_id":"dlg_1","text":"use main"}`))
		assert.False(t, ok, tool)
	}
}

// Everything else is still a step: the change hides Podium's own bookkeeping, not work.
func TestOtherToolsAreStillSteps(t *testing.T) {
	step, ok := DescribeActivity(toolActivity("read", `{"filePath":"internal/x.go"}`))
	assert.True(t, ok)
	assert.Equal(t, "Reading internal/x.go", step.Line())

	step, ok = DescribeActivity(toolActivity("task", `{"description":"look around"}`))
	assert.True(t, ok, "a harness's own subagent is work, unlike a Podium delegation")
	assert.Equal(t, "Delegating look around", step.Line())

	step, ok = DescribeActivity(toolActivity("podium_something_else", `{}`))
	assert.True(t, ok)
	assert.Equal(t, "Using podium_something_else", step.Line())
}
