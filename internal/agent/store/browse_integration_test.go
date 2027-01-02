//go:build integration

package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// browsesWhatIsListed checks BrowseChats against ListChats for one viewer: between its three
// lists it holds every chat of theirs and of the workspace's once, and counts as many.
func browsesWhatIsListed(t *testing.T, s *Store, login string, all, admin bool) {
	t.Helper()
	ctx := context.Background()
	want := map[string]bool{}
	for _, section := range []string{SectionMine, SectionWorkspace} {
		cs, _, err := s.ListChats(ctx, login, all, MaxPageLimit, "", ListChatsScope{
			Section: section, ExcludeLinear: true, LinearRail: true, Admin: admin,
		})
		require.NoError(t, err)
		for _, c := range cs {
			want[c.ID] = true
		}
	}
	var got []string
	counted := 0
	for _, whose := range []string{WhoseYours, WhoseShared, WhoseWorkspace} {
		page, err := s.BrowseChats(ctx, login, all, ChatBrowse{Whose: whose, Limit: MaxPageLimit, Admin: admin})
		require.NoError(t, err)
		assert.Len(t, page.Chats, page.Total, "%s: every chat counted is on the page", whose)
		got = append(got, chatIDs(page.Chats)...)
		if whose == WhoseYours {
			for _, n := range page.Counts {
				counted += n.All
			}
		}
	}
	ids := make([]string, 0, len(want))
	for id := range want {
		ids = append(ids, id)
	}
	assert.ElementsMatch(t, ids, got, "what %q browses is what they are listed", login)
	assert.Equal(t, len(want), counted)
}

func TestBrowseChatsListsWhatListChatsLists(t *testing.T) {
	t.Parallel()
	s := newStore(t)
	ctx := context.Background()
	member(t, s, alice, bob, carol)

	own, err := s.CreateChat(ctx, bob, "bob's own")
	require.NoError(t, err)
	named, err := s.CreateChat(ctx, alice, "named")
	require.NoError(t, err)
	everyone, err := s.CreateChat(ctx, alice, "everyone")
	require.NoError(t, err)
	_, err = s.CreateChat(ctx, alice, "private")
	require.NoError(t, err)
	_, err = s.ShareChat(ctx, named.ID, bob, RoleEditor, alice)
	require.NoError(t, err)
	_, err = s.SetChatGeneralAccess(ctx, everyone.ID, AccessMembers, RoleViewer)
	require.NoError(t, err)

	for _, who := range []string{alice, bob, carol, "stranger@else.com"} {
		browsesWhatIsListed(t, s, who, false, false)
	}
	browsesWhatIsListed(t, s, "local", true, true)

	for whose, want := range map[string]string{WhoseYours: own.ID, WhoseShared: named.ID, WhoseWorkspace: everyone.ID} {
		page, err := s.BrowseChats(ctx, bob, false, ChatBrowse{Whose: whose})
		require.NoError(t, err)
		assert.Equal(t, []string{want}, chatIDs(page.Chats), whose)
	}

	// Opened, it is one shared with them and the workspace's no longer.
	_, err = s.JoinChat(ctx, everyone.ID, bob, RoleViewer, GrantedByMembers)
	require.NoError(t, err)
	page, err := s.BrowseChats(ctx, bob, false, ChatBrowse{Whose: WhoseShared})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{named.ID, everyone.ID}, chatIDs(page.Chats))
	browsesWhatIsListed(t, s, bob, false, false)

	_, err = s.BrowseChats(ctx, bob, false, ChatBrowse{Whose: "everyone"})
	require.ErrorIs(t, err, ErrInvalidWhose)
	_, err = s.BrowseChats(ctx, "", false, ChatBrowse{})
	require.Error(t, err)
}

func TestBrowseChatsPagesSearchesAndCounts(t *testing.T) {
	t.Parallel()
	s := newStore(t)
	ctx := context.Background()
	member(t, s, alice)

	// The oldest chat is the one last spoken in, so the order is not the order of creation.
	start := time.Now().UTC().Add(-time.Hour)
	ids := make([]string, 7)
	for i := range ids {
		c, err := s.CreateChat(ctx, alice, fmt.Sprintf("chat %d", i))
		require.NoError(t, err)
		ids[i] = c.ID
		text := "nothing much"
		if i == 2 {
			text = "ask @[Priya Nair](mention:priya@fernhill.test) about 100% of it"
		}
		_, err = s.AppendChatMessage(ctx, ChatMessage{
			ChatID: c.ID, Role: RoleUser, Text: text, TS: start.Add(-time.Duration(i) * time.Minute),
		})
		require.NoError(t, err)
	}
	slack, err := s.CreateMirrorChat(ctx, "slack:C1:1.1", OriginSlack, "Alice", "chat in slack")
	require.NoError(t, err)
	_, err = s.AddChatParticipant(ctx, slack.ID, alice, JoinedSlack, time.Now())
	require.NoError(t, err)
	_, err = s.AppendChatMessage(ctx, ChatMessage{ChatID: slack.ID, Role: RoleUser, Text: "hi", TS: start.Add(-time.Hour)})
	require.NoError(t, err)

	first, err := s.BrowseChats(ctx, alice, false, ChatBrowse{Limit: 3})
	require.NoError(t, err)
	assert.Equal(t, ids[:3], chatIDs(first.Chats))
	assert.Equal(t, 8, first.Total)
	assert.Equal(t, []ChatCount{
		{Whose: WhoseYours, Source: OriginSlack, All: 1, Matching: 1},
		{Whose: WhoseYours, Source: "web", All: 7, Matching: 7},
	}, first.Counts)
	second, err := s.BrowseChats(ctx, alice, false, ChatBrowse{Limit: 3, Offset: 3})
	require.NoError(t, err)
	assert.Equal(t, ids[3:6], chatIDs(second.Chats))
	past, err := s.BrowseChats(ctx, alice, false, ChatBrowse{Limit: 3, Offset: 30})
	require.NoError(t, err)
	assert.Empty(t, past.Chats)
	assert.Equal(t, 8, past.Total, "the count says there are chats on an earlier page")

	// A source narrows the page and its total, not the other counts.
	web, err := s.BrowseChats(ctx, alice, false, ChatBrowse{Source: OriginSlack})
	require.NoError(t, err)
	assert.Equal(t, []string{slack.ID}, chatIDs(web.Chats))
	assert.Equal(t, 1, web.Total)
	assert.Equal(t, first.Counts, web.Counts)

	for query, want := range map[string][]string{
		"  CHAT 4 ":    {ids[4]},
		"@priya nair":  {ids[2]},
		"100%":         {ids[2]},
		"priya@fernhi": {},
		"_":            {},
	} {
		got, err := s.BrowseChats(ctx, alice, false, ChatBrowse{Query: query})
		require.NoError(t, err)
		assert.ElementsMatch(t, want, chatIDs(got.Chats), query)
		assert.Equal(t, len(want), got.Total, query)
		assert.Len(t, got.Counts, 2, "a source the search empties is still counted")
	}
	none, err := s.BrowseChats(ctx, alice, false, ChatBrowse{FilterPersonality: true, PersonalityID: "pers_x"})
	require.NoError(t, err)
	assert.Empty(t, none.Chats)
	podium, err := s.BrowseChats(ctx, alice, false, ChatBrowse{FilterPersonality: true})
	require.NoError(t, err)
	assert.Equal(t, 8, podium.Total)
}

// A chat that ran a playbook the caller may not use is neither listed, found nor counted,
// whether the conversation ran it or a task it delegated.
func TestBrowseChatsLeavesOutDeniedPlaybooks(t *testing.T) {
	t.Parallel()
	s := newStore(t)
	ctx := context.Background()
	member(t, s, alice)

	open, err := s.CreateChat(ctx, alice, "open")
	require.NoError(t, err)
	kept, err := s.CreateChat(ctx, alice, "payroll figures")
	require.NoError(t, err)
	for _, c := range []Chat{open, kept} {
		sess, err := s.UpsertSession(ctx, Session{SourceKind: "chat", SourceKey: ChatSourceKey(c.ID), Profile: "podium"})
		require.NoError(t, err)
		turn, err := s.CreateTurn(ctx, sess.ID, c.ID+"/1", Backend{})
		require.NoError(t, err)
		playbook := "general"
		if c.ID == kept.ID {
			playbook = "analyst"
		}
		_, err = s.CreateDelegation(ctx, NewDelegation{
			SessionID: sess.ID, TurnID: turn.ID, TriggerRef: c.ID + "/1", Playbook: playbook, Instruction: "go",
		})
		require.NoError(t, err)
	}

	page, err := s.BrowseChats(ctx, alice, false, ChatBrowse{})
	require.NoError(t, err)
	assert.Equal(t, 2, page.Total)
	page, err = s.BrowseChats(ctx, alice, false, ChatBrowse{DeniedPlaybooks: []string{"analyst"}})
	require.NoError(t, err)
	assert.Equal(t, []string{open.ID}, chatIDs(page.Chats))
	assert.Equal(t, []ChatCount{{Whose: WhoseYours, Source: "web", All: 1, Matching: 1}}, page.Counts)
	page, err = s.BrowseChats(ctx, alice, false, ChatBrowse{Query: "payroll", DeniedPlaybooks: []string{"analyst"}})
	require.NoError(t, err)
	assert.Zero(t, page.Total)
}
