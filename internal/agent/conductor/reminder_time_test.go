package conductor

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestASpanFromNowIsNeverShorterThanAsked(t *testing.T) {
	for _, c := range []struct {
		now, in, want string
	}{
		{"2026-12-28T02:38:58Z", "1m", "2026-12-28T02:40:00Z"}, // not 02:39, two seconds away
		{"2026-12-28T02:38:00Z", "1m", "2026-12-28T02:39:00Z"}, // on the minute already
		{"2026-12-28T02:38:01Z", "2h", "2026-12-28T04:39:00Z"},
		{"2026-12-28T23:59:30Z", "1h30m", "2026-12-29T01:30:00Z"},
		{"2026-12-28T09:00:00Z", "1w", "2027-01-04T09:00:00Z"},
	} {
		now, err := time.Parse(time.RFC3339, c.now)
		require.NoError(t, err)
		due, tz, err := ReminderTime("", c.in, "", "", now)
		require.NoError(t, err, c.in)
		assert.Equal(t, c.want, due.UTC().Format(time.RFC3339), "%s at %s", c.in, c.now)
		assert.False(t, due.Before(now.Add(mustSpan(t, c.in))), "never early")
		assert.Equal(t, "UTC", tz)
	}
}

func TestATimeOfDayIsReadWhereThePersonIs(t *testing.T) {
	now := time.Date(2026, 12, 28, 2, 0, 0, 0, time.UTC)
	due, tz, err := ReminderTime("2026-12-28T09:00", "", "America/Toronto", "", now)
	require.NoError(t, err)
	assert.Equal(t, "2026-12-28T14:00:00Z", due.Format(time.RFC3339))
	assert.Equal(t, "America/Toronto", tz)

	_, _, err = ReminderTime("2026-12-28T09:00", "1h", "", "", now)
	assert.ErrorIs(t, err, ErrInvalidReminderCall, "at and in together")
	_, _, err = ReminderTime("", "soon", "", "", now)
	assert.ErrorIs(t, err, ErrInvalidReminderCall)
}

func mustSpan(t *testing.T, in string) time.Duration {
	t.Helper()
	switch in {
	case "1w":
		return 7 * 24 * time.Hour
	}
	d, err := time.ParseDuration(in)
	require.NoError(t, err)
	return d
}
