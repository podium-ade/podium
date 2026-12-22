package api

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"connectrpc.com/connect"

	podiumv1 "github.com/podium-ade/podium/internal/proto/podium/v1"
)

// serviceAccountPrefix starts a service account's login (internal/server/store).
const serviceAccountPrefix = "service:"

// ServiceAccounts looks a service account up at podium-server. *podium.Client satisfies it.
type ServiceAccounts interface {
	ServiceAccount(ctx context.Context, login string) (*podiumv1.ServiceAccount, error)
}

// SetServiceAccounts lets admins, owners and a service account's owner manage its connected
// accounts here, by naming it in for_login. Without it, for_login is refused.
func (s *AgentService) SetServiceAccounts(a ServiceAccounts) { s.serviceAccounts = a }

// connectionOwner is whose connection a request touches: forLogin when the caller may manage
// that service account, else the caller's own (personal is what the caller's own would be,
// "" for a caller who is not a person). Built-in admins and owners and the dev token may manage
// every service account (Infra), and the person who owns one may manage it.
func (s *AgentService) connectionOwner(ctx context.Context, forLogin, personal string) (string, error) {
	forLogin = strings.TrimSpace(forLogin)
	if forLogin == "" {
		return personal, nil
	}
	if !strings.HasPrefix(forLogin, serviceAccountPrefix) {
		return "", connect.NewError(connect.CodePermissionDenied,
			errors.New("a connection belongs to the person who made it; for_login names only a service account"))
	}
	if s.serviceAccounts == nil {
		return "", connect.NewError(connect.CodeFailedPrecondition,
			errors.New("this conductor is not connected to podium-server, so it has no service accounts"))
	}
	acct, err := s.serviceAccounts.ServiceAccount(ctx, forLogin)
	if connect.CodeOf(err) == connect.CodeNotFound {
		return "", connect.NewError(connect.CodeNotFound, fmt.Errorf("there is no service account %s", forLogin))
	}
	if err != nil {
		return "", connect.NewError(connect.CodeUnavailable, err)
	}
	if !Infra(ctx) && Login(ctx) != acct.GetOwner() {
		return "", connect.NewError(connect.CodePermissionDenied,
			fmt.Errorf("only admins, owners and %s can manage %s's connections", acct.GetOwner(), acct.GetName()))
	}
	return acct.GetLogin(), nil
}

// isServiceAccount reports whether login is a service account's.
func isServiceAccount(login string) bool { return strings.HasPrefix(login, serviceAccountPrefix) }
