package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

// auditWriter is the store's half of AuditService.
type auditWriter interface {
	Audit(ctx context.Context, actor, action, subject string, details map[string]any) error
	ListAuditPage(ctx context.Context, q store.AuditQuery) ([]store.AuditEntry, bool, error)
}

// maxAuditPrefixes bounds one ListAuditLog's filter: a screen asks for a handful of kinds.
const maxAuditPrefixes = 32

// maxAuditDetailsBytes bounds what one row may carry. A sharing decision is a few fields.
const maxAuditDetailsBytes = 8 << 10

// AuditService is the conductor's way into audit_log. See proto/podium/v1/audit.proto.
type AuditService struct {
	store  auditWriter
	logger *slog.Logger
}

// NewAuditService returns the handlers.
func NewAuditService(st auditWriter, logger *slog.Logger) *AuditService {
	if logger == nil {
		logger = slog.Default()
	}
	return &AuditService{store: st, logger: logger}
}

// conductorActions is every action the conductor may record. A closed list rather than a
// prefix check alone, so a typo in the conductor is an error here instead of a new row kind.
var conductorActions = map[string]bool{
	"chat.share":          true,
	"chat.unshare":        true,
	"chat.general_access": true,
	"chat.link_reset":     true,
	"chat.join":           true,
	"chat.leave":          true,
	"chat.delete":         true,
	"chat.start":          true,
	// Routines (docs/agent.md, "Routines"): who set one up, changed what it is told, paused,
	// resumed, ran or stopped it, and the per-person limits.
	"routine.create": true,
	"routine.update": true,
	"routine.delete": true,
	"routine.pause":  true,
	"routine.resume": true,
	"routine.run":    true,
	"routine.cancel": true,
	"routine.limits": true,
	// A turn that wrote as the organization's Linear app or GitHub App for somebody: who
	// asked, and where (docs/agent.md, "Who a turn acts as").
	"identity.on_behalf": true,
	// A playbook ran as a service account for somebody outside Podium.
	"identity.run_as": true,
}

// RecordAudit writes one row, for the conductor only.
func (s *AuditService) RecordAudit(
	ctx context.Context, req *connect.Request[podiumv1.RecordAuditRequest],
) (*connect.Response[podiumv1.RecordAuditResponse], error) {
	id, ok := transport.From(ctx)
	if !ok || id.Kind != transport.KindAgent {
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("record audit: only the conductor records audit entries"))
	}
	action := req.Msg.GetAction()
	if !conductorActions[action] {
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("record audit: the conductor may not record "+action))
	}
	actor, subject := strings.TrimSpace(req.Msg.GetActor()), strings.TrimSpace(req.Msg.GetSubject())
	if actor == "" || subject == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("record audit: actor and subject are required"))
	}
	var details map[string]any
	if raw := req.Msg.GetDetailsJson(); raw != "" {
		if len(raw) > maxAuditDetailsBytes {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("record audit: details are too large"))
		}
		if err := json.Unmarshal([]byte(raw), &details); err != nil {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("record audit: details_json is not a JSON object"))
		}
	}
	if err := s.store.Audit(ctx, actor, action, subject, details); err != nil {
		s.logger.ErrorContext(ctx, "recording the conductor's audit entry failed", "action", action, "error", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("record audit: the entry could not be written"))
	}
	return connect.NewResponse(&podiumv1.RecordAuditResponse{}), nil
}

// ListAuditLog reads audit_log for built-in admins and owners (the access catalog's
// adminOnly) and the local token. The conductor writes entries and has no reason to read them.
func (s *AuditService) ListAuditLog(
	ctx context.Context, req *connect.Request[podiumv1.ListAuditLogRequest],
) (*connect.Response[podiumv1.ListAuditLogResponse], error) {
	if id, ok := transport.From(ctx); ok && id.Kind == transport.KindAgent {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("list audit log: not for the conductor"))
	}
	prefixes := make([]string, 0, len(req.Msg.GetActionPrefixes()))
	for _, p := range req.Msg.GetActionPrefixes() {
		if p = strings.TrimSpace(p); p != "" {
			prefixes = append(prefixes, p)
		}
	}
	if len(prefixes) > maxAuditPrefixes {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("list audit log: too many action prefixes"))
	}
	if req.Msg.GetBeforeId() < 0 || req.Msg.GetLimit() < 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("list audit log: before_id and limit cannot be negative"))
	}
	entries, more, err := s.store.ListAuditPage(ctx, store.AuditQuery{
		Prefixes: prefixes,
		Actor:    strings.TrimSpace(req.Msg.GetActor()),
		Subject:  strings.TrimSpace(req.Msg.GetSubject()),
		BeforeID: req.Msg.GetBeforeId(),
		Limit:    int(req.Msg.GetLimit()),
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "reading the audit log failed", "error", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("list audit log: the log could not be read"))
	}
	out := make([]*podiumv1.AuditEntry, 0, len(entries))
	for _, e := range entries {
		details := "{}"
		if len(e.Details) > 0 {
			if raw, err := json.Marshal(e.Details); err == nil {
				details = string(raw)
			}
		}
		out = append(out, &podiumv1.AuditEntry{
			Id: e.ID, At: timestamppb.New(e.TS), Actor: e.Actor, Action: e.Action, Subject: e.Subject, DetailsJson: details,
		})
	}
	return connect.NewResponse(&podiumv1.ListAuditLogResponse{Entries: out, More: more}), nil
}
