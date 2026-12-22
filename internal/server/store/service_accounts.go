package store

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/podium-ade/podium/internal/server/store/db"
)

// ServiceAccountPrefix starts every service account's login. No identity provider returns a
// login with a colon, so a service account's login can never be a person's.
const ServiceAccountPrefix = "service:"

// RoleService is the built-in role a service account reads as. It is no role a person can
// hold, and it gives nothing: a service account has only its custom roles.
const RoleService = "service"

// ErrServiceAccountNameTaken is CreateServiceAccount naming one the way another is named.
var ErrServiceAccountNameTaken = errors.New("store: a service account with that name exists")

var serviceAccountName = regexp.MustCompile(`^[a-z][a-z0-9-]{1,39}$`)

// ServiceAccount is an identity that is not a person: a playbook can run as one, it holds
// custom roles, connected accounts and secrets of its own, and it cannot sign in. Owner is the
// person answerable for it, who may manage its connections and secrets along with admins.
type ServiceAccount struct {
	Login       string
	Name        string
	Description string
	Owner       string
	CreatedBy   string
	CreatedAt   time.Time
	UpdatedBy   string
	UpdatedAt   time.Time
}

// IsServiceAccountLogin reports whether login has the form of a service account's. Only
// GetServiceAccount says whether one exists.
func IsServiceAccountLogin(login string) bool {
	return strings.HasPrefix(login, ServiceAccountPrefix)
}

// ServiceAccountLogin is the login a service account of that name has.
func ServiceAccountLogin(name string) string { return ServiceAccountPrefix + name }

// ListServiceAccounts returns every service account, by name.
func (s *Store) ListServiceAccounts(ctx context.Context) ([]ServiceAccount, error) {
	rows, err := s.q.ListServiceAccounts(ctx)
	if err != nil {
		return nil, fmt.Errorf("list service accounts: %w", err)
	}
	out := make([]ServiceAccount, 0, len(rows))
	for _, row := range rows {
		out = append(out, serviceAccountFromRow(row))
	}
	return out, nil
}

// GetServiceAccount returns the service account with that login, or ErrNotFound for any
// other login, a person's included.
func (s *Store) GetServiceAccount(ctx context.Context, login string) (ServiceAccount, error) {
	if !IsServiceAccountLogin(login) {
		return ServiceAccount{}, fmt.Errorf("service account %s: %w", login, ErrNotFound)
	}
	row, err := s.q.GetServiceAccount(ctx, login)
	if noRows(err) {
		return ServiceAccount{}, fmt.Errorf("service account %s: %w", login, ErrNotFound)
	}
	if err != nil {
		return ServiceAccount{}, fmt.Errorf("select service account %s: %w", login, err)
	}
	return serviceAccountFromRow(row), nil
}

// CreateServiceAccount adds one. name is its permanent handle, lowercase letters, digits and
// dashes; owner must be a person Podium knows.
func (s *Store) CreateServiceAccount(ctx context.Context, actor, name, description, owner string) (ServiceAccount, error) {
	name = strings.TrimSpace(name)
	if !serviceAccountName.MatchString(name) {
		return ServiceAccount{}, fmt.Errorf("%w: a service account's name is 2 to 40 lowercase letters, digits and dashes, starting with a letter", ErrInvalidArgument)
	}
	description, err := cleanServiceDescription(description)
	if err != nil {
		return ServiceAccount{}, err
	}
	login := ServiceAccountLogin(name)
	var out ServiceAccount
	err = s.inTx(ctx, func(q *db.Queries) error {
		if err := requirePerson(ctx, q, owner); err != nil {
			return err
		}
		if err := q.InsertServiceAccountUser(ctx, db.InsertServiceAccountUserParams{Login: login, DisplayName: &name}); err != nil {
			if isUniqueViolation(err) {
				return fmt.Errorf("create service account %q: %w", name, ErrServiceAccountNameTaken)
			}
			return fmt.Errorf("create service account %q: %w", name, err)
		}
		row, err := q.InsertServiceAccount(ctx, db.InsertServiceAccountParams{
			Login: login, Name: name, Description: description, Owner: owner, CreatedBy: actor,
		})
		if err != nil {
			return fmt.Errorf("create service account %q: %w", name, err)
		}
		out = serviceAccountFromRow(row)
		return nil
	})
	return out, err
}

// UpdateServiceAccount changes a service account's description and owner. Its name is its
// login and does not change.
func (s *Store) UpdateServiceAccount(ctx context.Context, actor, login, description, owner string) (ServiceAccount, error) {
	description, err := cleanServiceDescription(description)
	if err != nil {
		return ServiceAccount{}, err
	}
	var out ServiceAccount
	err = s.inTx(ctx, func(q *db.Queries) error {
		if err := requirePerson(ctx, q, owner); err != nil {
			return err
		}
		row, err := q.UpdateServiceAccount(ctx, db.UpdateServiceAccountParams{
			Login: login, Description: description, Owner: owner, UpdatedBy: actor,
		})
		if noRows(err) {
			return fmt.Errorf("service account %s: %w", login, ErrNotFound)
		}
		if err != nil {
			return fmt.Errorf("update service account %s: %w", login, err)
		}
		out = serviceAccountFromRow(row)
		return nil
	})
	return out, err
}

// DeleteServiceAccount removes a service account with its role grants and its personal
// secrets, which hold its connected accounts' tokens. What the conductor keeps about its
// connections is the conductor's to remove.
func (s *Store) DeleteServiceAccount(ctx context.Context, login string) error {
	if !IsServiceAccountLogin(login) {
		return fmt.Errorf("service account %s: %w", login, ErrNotFound)
	}
	return s.inTx(ctx, func(q *db.Queries) error {
		if _, err := q.DeletePersonalSecretsOf(ctx, login); err != nil {
			return fmt.Errorf("delete the secrets of %s: %w", login, err)
		}
		if err := q.DeleteSessionsOf(ctx, login); err != nil {
			return fmt.Errorf("delete the sessions of %s: %w", login, err)
		}
		n, err := q.DeleteServiceAccountUser(ctx, login)
		if err != nil {
			return fmt.Errorf("delete service account %s: %w", login, err)
		}
		if n == 0 {
			return fmt.Errorf("service account %s: %w", login, ErrNotFound)
		}
		return nil
	})
}

// requirePerson refuses an owner that is not a person Podium knows: nobody, an unknown login,
// or another service account.
func requirePerson(ctx context.Context, q *db.Queries, login string) error {
	if strings.TrimSpace(login) == "" {
		return fmt.Errorf("%w: a service account needs an owner", ErrInvalidArgument)
	}
	if IsServiceAccountLogin(login) {
		return fmt.Errorf("%w: a service account's owner is a person", ErrInvalidArgument)
	}
	if _, err := q.GetUser(ctx, login); err != nil {
		if noRows(err) {
			return fmt.Errorf("%w: %s is not a member of this organization", ErrInvalidArgument, login)
		}
		return fmt.Errorf("select user %s: %w", login, err)
	}
	return nil
}

func cleanServiceDescription(description string) (string, error) {
	description = strings.TrimSpace(description)
	if len([]rune(description)) > 200 {
		return "", fmt.Errorf("%w: a service account's description is at most 200 characters", ErrInvalidArgument)
	}
	return description, nil
}

func serviceAccountFromRow(row db.ServiceAccount) ServiceAccount {
	return ServiceAccount{
		Login: row.Login, Name: row.Name, Description: row.Description, Owner: row.Owner,
		CreatedBy: row.CreatedBy, CreatedAt: row.CreatedAt, UpdatedBy: row.UpdatedBy, UpdatedAt: row.UpdatedAt,
	}
}
