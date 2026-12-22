package chat

// A reminder's follow-up (docs/agent.md, "Reminders"): when a reminder its owner asked to be
// followed up comes due, the assistant is started in the conversation it was set in, as that
// person, with the reminder's note as what to do. It is started here, through the conversation's
// web chat, the way a routine's run in a ticket's conversation is: a web chat's turn answers in
// the web chat, and a Linear issue's is relayed to the issue (conductor/relay.go).

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/store"
)

// FollowUp is one reminder's follow-up to start.
type FollowUp struct {
	ChatID     string
	Login      string
	ReminderID string
	Note       string
	// DueAt is when the reminder was for, which the instruction says when it is late.
	DueAt time.Time
}

// RunFollowUp starts a reminder's follow-up in its conversation. It refuses a chat that is busy
// on this conductor (ErrChatBusy); the scheduler has already asked the database about the
// others. The note is not written into the chat's record as anybody's message: the reminder's
// own line, said just before, is what the conversation reads, and the note goes into the turn's
// brief as its instruction.
func (s *Source) RunFollowUp(ctx context.Context, f FollowUp) error {
	if f.ChatID == "" || f.Login == "" || strings.TrimSpace(f.Note) == "" {
		return errors.New("run follow-up: a chat, a person and a note are required")
	}
	chat, err := s.store.GetChat(ctx, f.ChatID)
	if err != nil {
		return err
	}
	// Somebody who can no longer write in the conversation is not started in it.
	if err := s.mayWrite(ctx, chat, f.Login); err != nil {
		return err
	}
	personalityName, personalityPrompt, override, err := s.personalityFor(ctx, chat)
	if err != nil {
		return err
	}

	s.mu.Lock()
	st := s.live[f.ChatID]
	if st == nil {
		st = &live{}
		s.live[f.ChatID] = st
	}
	if st.busy {
		s.mu.Unlock()
		return ErrChatBusy
	}
	st.busy, st.spoke = true, false
	s.mu.Unlock()

	sourceKey := chat.SourceKey
	if sourceKey == "" {
		sourceKey = store.ChatSourceKey(f.ChatID)
	}
	ev := conductor.InboundEvent{
		SourceKind:        conductor.SourceChat,
		SourceKey:         sourceKey,
		Ref:               f.ChatID,
		Author:            f.Login,
		Login:             f.Login,
		Text:              FollowUpInstruction(f, time.Now().UTC()),
		TS:                time.Now().UTC(),
		URL:               s.URL(f.ChatID),
		Override:          override,
		BriefKind:         conductor.SourceChat,
		PersonalityName:   personalityName,
		PersonalityPrompt: personalityPrompt,
		Mentioned:         true,
		ChatID:            f.ChatID,
		ReminderID:        f.ReminderID,
	}
	select {
	case s.events <- ev:
		return nil
	case <-ctx.Done():
		s.release(f.ChatID)
		return fmt.Errorf("run follow-up in chat %s: %w", f.ChatID, ctx.Err())
	}
}

// FollowUpInstruction is what a follow-up's turn is asked to do.
func FollowUpInstruction(f FollowUp, now time.Time) string {
	late := ""
	if d := now.Sub(f.DueAt); !f.DueAt.IsZero() && d > 5*time.Minute {
		late = fmt.Sprintf(" It was due %s ago; the conversation was busy or Podium was down until now.", d.Round(time.Minute))
	}
	return "A reminder you set for me earlier, at my request, has come due, and I asked you to follow up on it " +
		"now. It has just been said in this conversation." + late + " What I asked you to do then:\n\n" +
		strings.TrimSpace(f.Note) + "\n\nDo it now, and tell me here what you found or did."
}
