// Package pgtest gives an integration test a Postgres database of its own.
package pgtest

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var seq atomic.Int64

// NewDatabase creates an empty database on the server at adminURL, named after prefix, and
// returns its URL. The database is dropped when the test ends: PODIUM_TEST_POSTGRES_URL may
// point the suite at a server that outlives it, and thousands of leftovers make that server's
// crash recovery, which syncs every file it has, take minutes.
//
// Cleanups run last in, first out, so whatever the test opens on the database afterwards is
// closed before the drop.
func NewDatabase(t testing.TB, adminURL, prefix string) string {
	t.Helper()
	name := fmt.Sprintf("%s_%d_%d", prefix, os.Getpid(), seq.Add(1))

	u, err := url.Parse(adminURL)
	require.NoError(t, err)
	require.NoError(t, exec(adminURL, fmt.Sprintf("create database %q", name)))
	t.Cleanup(func() {
		// force: a connection the test leaked must not keep its database alive.
		assert.NoError(t, exec(adminURL, fmt.Sprintf("drop database if exists %q with (force)", name)))
	})

	u.Path = "/" + name
	return u.String()
}

// exec runs one statement on a connection of its own. It does not take the test's context,
// which is already cancelled when cleanups run.
func exec(dsn, sql string) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close(ctx) }()
	_, err = conn.Exec(ctx, sql)
	return err
}
