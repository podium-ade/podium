package api

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestARunsAnswerIsOneLineWithoutItsLinks(t *testing.T) {
	for in, want := range map[string]string{
		"": "",
		"**Approve**: the pull request is ok to merge. Review: https://github.com/acme/api/pull/4#r1\n\nI couldn't run the tests.": "Approve: the pull request is ok to merge.",
		"**Nits**, posted as an approval: https://github.com/acme/api/pull/4#r1\n\nMore.":                                          "Nits, posted as an approval",
		"## Done\nSee [the run](https://ci.acme.test/1) in `api`.":                                                                 "Done See the run in api.",
	} {
		assert.Equal(t, want, answerLine(in))
	}
	long := []rune(answerLine(strings.Repeat("é ", 400)))
	assert.LessOrEqual(t, len(long), maxAnswerLine)
	assert.Equal(t, '…', long[len(long)-1])
}
