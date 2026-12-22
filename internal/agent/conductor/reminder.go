package conductor

// A reminder said in the conversation it was set in (docs/agent.md, "Reminders"). The
// scheduler in internal/agent/reminders decides when; this is how it is said, through the
// same path an answer takes, so a Slack thread, a Linear issue and a web chat each hear it
// their own way, and a conversation that lives elsewhere keeps it in its record and owes it
// through the outbox.

import (
	"context"
	"errors"
	"fmt"
)

// ErrNoSource is a conversation whose source this conductor does not have now: Slack or
// Linear is not connected. Saying it can be tried again later.
var ErrNoSource = errors.New("the conversation's source is not connected")

// PostReminder says text in the conversation ref names, through the source of kind, as one
// line of the assistant's. It is said whether anybody reads it or not; the caller checks the
// conversation is not in the middle of a turn first.
func (c *Conductor) PostReminder(ctx context.Context, kind, ref, text string) error {
	src := c.sourceForRef(ctx, kind, ref)
	if src == nil {
		return fmt.Errorf("%w: %s", ErrNoSource, kind)
	}
	c.post(ctx, src, ref, Outbound{Type: OutFinal, Text: text})
	return nil
}

// noteReminderTurn links a reminder's follow-up to the turn it started, so the turn's spend is
// counted with its owner's routines (store.PersonRoutineSpendSince).
func (c *Conductor) noteReminderTurn(ctx context.Context, turnID string, ev InboundEvent) {
	if ev.ReminderID == "" || c.store == nil {
		return
	}
	if err := c.store.LinkReminderTurn(ctx, ev.ReminderID, turnID); err != nil {
		c.logger.WarnContext(ctx, "linking a reminder's follow-up to its turn failed",
			"reminder_id", ev.ReminderID, "turn_id", turnID, "error", err)
	}
}
