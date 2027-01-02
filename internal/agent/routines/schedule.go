// Package routines is the conductor's scheduler for routines (docs/agent.md, "Routines"): a
// recurring job an agent does in one chat of its own. The leading conductor ticks; each due
// routine is fired as a turn in its chat, and each run is settled once its turn has ended.
package routines

import (
	"time"

	"github.com/podium-ade/podium/internal/agent/schedule"
)

// MinPersonalInterval is the shortest gap a personal routine's schedule may leave between two
// runs. A run is a model turn, and a person's routine that fires every minute is a bill, not a
// job.
const MinPersonalInterval = 15 * time.Minute

// MinSystemInterval is the shortest gap a system routine may leave. An admin sets it up and
// its spend cap bounds it, so it may watch something every minute.
const MinSystemInterval = time.Minute

// Schedule is a routine's parsed schedule. Reminders read theirs with the same package.
type Schedule = schedule.Schedule

// ErrInvalidSchedule is a schedule that cannot be used. The message says why.
var ErrInvalidSchedule = schedule.ErrInvalid

// Parse reads a cron expression in an IANA timezone.
func Parse(expr, tz string) (Schedule, error) { return schedule.Parse(expr, tz) }

// Describe says a schedule in words.
func Describe(expr string) string { return schedule.Describe(expr) }

// Jitter is a routine's fixed offset past its scheduled minute, from its id.
func Jitter(routineID string) time.Duration { return schedule.Jitter(routineID) }
