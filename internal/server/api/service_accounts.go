package api

import (
	"context"
	"errors"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
	"github.com/podium-ade/podium/internal/server/store"
	"github.com/podium-ade/podium/internal/transport"
)

// mayManageServiceAccount is whether the caller may manage a service account's connections
// and secrets: the dev token, a built-in admin or owner, or the person who owns it. The
// conductor applies the same rule to what the proxy tells it (internal/agent/api).
func mayManageServiceAccount(ctx context.Context, users userLookup, acct store.ServiceAccount) bool {
	id, ok := transport.From(ctx)
	if !ok {
		return false
	}
	switch id.Kind {
	case transport.KindLocalToken:
		return true
	case transport.KindUser:
		if id.Login == "" {
			return false
		}
		if id.Login == acct.Owner {
			return true
		}
		if users == nil {
			return false
		}
		caller, err := users.UserAccess(ctx, id.Login)
		return err == nil && caller.IsAdmin()
	default:
		return false
	}
}

// ListServiceAccounts returns every service account, with the custom roles it holds and
// whether the caller may manage it.
func (s *UserService) ListServiceAccounts(
	ctx context.Context,
	_ *connect.Request[podiumv1.ListServiceAccountsRequest],
) (*connect.Response[podiumv1.ListServiceAccountsResponse], error) {
	rows, err := s.store.ListServiceAccounts(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	grants, err := s.store.UserRoleGrants(ctx)
	if err != nil {
		return nil, storeError(err)
	}
	out := make([]*podiumv1.ServiceAccount, 0, len(rows))
	for _, a := range rows {
		out = append(out, s.serviceAccountToProto(ctx, a, grants[a.Login]))
	}
	return connect.NewResponse(&podiumv1.ListServiceAccountsResponse{Accounts: out}), nil
}

// CreateServiceAccount adds one. It holds no roles until an owner gives it some.
func (s *UserService) CreateServiceAccount(
	ctx context.Context,
	req *connect.Request[podiumv1.CreateServiceAccountRequest],
) (*connect.Response[podiumv1.CreateServiceAccountResponse], error) {
	a, err := s.store.CreateServiceAccount(ctx, login(ctx), req.Msg.GetName(), req.Msg.GetDescription(), req.Msg.GetOwner())
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionServiceAccountCreate, a.Login, map[string]any{"owner": a.Owner, "description": a.Description})
	return connect.NewResponse(&podiumv1.CreateServiceAccountResponse{Account: s.serviceAccountToProto(ctx, a, nil)}), nil
}

// UpdateServiceAccount changes a service account's description and owner.
func (s *UserService) UpdateServiceAccount(
	ctx context.Context,
	req *connect.Request[podiumv1.UpdateServiceAccountRequest],
) (*connect.Response[podiumv1.UpdateServiceAccountResponse], error) {
	target := req.Msg.GetLogin()
	before, err := s.store.GetServiceAccount(ctx, target)
	if err != nil {
		return nil, storeError(err)
	}
	a, err := s.store.UpdateServiceAccount(ctx, login(ctx), target, req.Msg.GetDescription(), req.Msg.GetOwner())
	if err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionServiceAccountUpdate, a.Login, map[string]any{
		"owner": a.Owner, "was_owner": before.Owner, "description": a.Description,
	})
	roles, err := s.store.UserCustomRoleIDs(ctx, a.Login)
	if err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&podiumv1.UpdateServiceAccountResponse{Account: s.serviceAccountToProto(ctx, a, roles)}), nil
}

// DeleteServiceAccount removes one, with its role grants and its personal secrets. The web
// disconnects its connected accounts at the conductor first.
func (s *UserService) DeleteServiceAccount(
	ctx context.Context,
	req *connect.Request[podiumv1.DeleteServiceAccountRequest],
) (*connect.Response[podiumv1.DeleteServiceAccountResponse], error) {
	target := req.Msg.GetLogin()
	before, err := s.store.GetServiceAccount(ctx, target)
	if err != nil {
		return nil, storeError(err)
	}
	if err := s.store.DeleteServiceAccount(ctx, target); err != nil {
		return nil, storeError(err)
	}
	s.audit(ctx, store.ActionServiceAccountDelete, target, map[string]any{"owner": before.Owner})
	return connect.NewResponse(&podiumv1.DeleteServiceAccountResponse{}), nil
}

// GetServiceAccount answers the conductor only: it decides from the owner whether a caller
// may manage the account's connections.
func (s *UserService) GetServiceAccount(
	ctx context.Context,
	req *connect.Request[podiumv1.GetServiceAccountRequest],
) (*connect.Response[podiumv1.GetServiceAccountResponse], error) {
	if id, ok := transport.From(ctx); !ok || id.Kind != transport.KindAgent {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("only the conductor looks up a service account"))
	}
	a, err := s.store.GetServiceAccount(ctx, req.Msg.GetLogin())
	if err != nil {
		return nil, storeError(err)
	}
	roles, err := s.store.UserCustomRoleIDs(ctx, a.Login)
	if err != nil {
		return nil, storeError(err)
	}
	return connect.NewResponse(&podiumv1.GetServiceAccountResponse{Account: s.serviceAccountToProto(ctx, a, roles)}), nil
}

func (s *UserService) serviceAccountToProto(ctx context.Context, a store.ServiceAccount, roles []string) *podiumv1.ServiceAccount {
	if roles == nil {
		roles = []string{}
	}
	return &podiumv1.ServiceAccount{
		Login:         a.Login,
		Name:          a.Name,
		Description:   a.Description,
		Owner:         a.Owner,
		CustomRoleIds: roles,
		CreatedBy:     a.CreatedBy,
		CreatedAt:     timestamppb.New(a.CreatedAt),
		Manageable:    mayManageServiceAccount(ctx, s.store, a),
	}
}
