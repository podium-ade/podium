package access

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestFromStringsRefusesWhatTheCatalogDoesNotOffer(t *testing.T) {
	t.Parallel()
	_, err := FromStrings(map[string]string{"nope": "view"})
	require.ErrorContains(t, err, "not a permission area")
	_, err = FromStrings(map[string]string{"tasks": "admin"})
	require.ErrorContains(t, err, "not a level")
	// Changing people and roles is the owner's: no role can be given members:edit.
	_, err = FromStrings(map[string]string{"members": "edit"})
	require.ErrorContains(t, err, "cannot be given edit")
	// Everybody reads the organization's name, so it offers edit alone.
	_, err = FromStrings(map[string]string{"organization": "view"})
	require.ErrorContains(t, err, "cannot be given view")

	p, err := FromStrings(map[string]string{"Tasks": "EDIT", "memory": "none", "usage": "view"})
	require.NoError(t, err)
	require.Equal(t, Permissions{Tasks: Edit, Usage: View}, p)
}

func TestAddOnlyRaises(t *testing.T) {
	t.Parallel()
	p := Permissions{Tasks: Edit, Chat: View}
	p.Add(Permissions{Tasks: View, Chat: Edit, Memory: View})
	require.Equal(t, Permissions{Tasks: Edit, Chat: Edit, Memory: View}, p)
}

func TestHeaderRoundTripsAndDropsWhatItCannotRead(t *testing.T) {
	t.Parallel()
	p := Permissions{Tasks: Edit, Usage: View, Memory: None}
	require.Equal(t, "tasks:edit,usage:view", p.Header())
	require.Equal(t, Permissions{Tasks: Edit, Usage: View}, ParseHeader(p.Header()))
	require.Equal(t, Permissions{Chat: View}, ParseHeader("chat:view, future:edit,tasks:root,broken"))
}

func TestFullHoldsEveryAreaAtItsTop(t *testing.T) {
	t.Parallel()
	full := Full()
	require.Len(t, full, len(Catalog))
	require.Equal(t, View, full[Members])
	require.Equal(t, Edit, full[Organization])
	require.True(t, full.Allows(Secrets, Edit))
}

func TestDefaultMemberOnlyUsesLevelsTheCatalogOffers(t *testing.T) {
	t.Parallel()
	_, err := FromStrings(DefaultMember().Strings())
	require.NoError(t, err)
}
