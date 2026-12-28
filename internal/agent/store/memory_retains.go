package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	db "github.com/podium-ade/podium/internal/agent/store/db"
)

// QueuedRetain is one finished turn the shared memory has still to be given (0060). Item is the
// conductor's encoding; the store does not know its shape.
type QueuedRetain struct {
	TurnID string
	Item   []byte
}

// QueueMemoryRetain keeps one turn's item until the shared memory can take it.
func (s *Store) QueueMemoryRetain(ctx context.Context, turnID string, item []byte) error {
	if err := s.q.QueueMemoryRetain(ctx, db.QueueMemoryRetainParams{TurnID: turnID, Item: item}); err != nil {
		return fmt.Errorf("queue turn %s for the shared memory: %w", turnID, err)
	}
	return nil
}

// ClaimMemoryRetain takes the queued item due longest, which nobody else is handed for lease.
// ErrNotFound means nothing is due.
func (s *Store) ClaimMemoryRetain(ctx context.Context, lease time.Duration) (QueuedRetain, error) {
	row, err := s.q.ClaimMemoryRetain(ctx, lease.Seconds())
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return QueuedRetain{}, ErrNotFound
	case err != nil:
		return QueuedRetain{}, fmt.Errorf("claim a turn queued for the shared memory: %w", err)
	}
	return QueuedRetain{TurnID: row.TurnID, Item: row.Item}, nil
}

// DeleteMemoryRetain forgets a queued item, because the shared memory has it.
func (s *Store) DeleteMemoryRetain(ctx context.Context, turnID string) error {
	if err := s.q.DeleteMemoryRetain(ctx, turnID); err != nil {
		return fmt.Errorf("drop turn %s from the shared memory's queue: %w", turnID, err)
	}
	return nil
}

// ExpireMemoryRetains drops what has waited longer than maxAge and says how many went.
func (s *Store) ExpireMemoryRetains(ctx context.Context, maxAge time.Duration) (int64, error) {
	n, err := s.q.ExpireMemoryRetains(ctx, maxAge.Seconds())
	if err != nil {
		return 0, fmt.Errorf("expire the shared memory's queue: %w", err)
	}
	return n, nil
}
