package store

import (
	"context"
	"errors"
	"fmt"
	"strings"

	db "github.com/podium-ade/podium/internal/agent/store/db"
)

// Whose chat it is to the one looking: the three lists of the All chats page.
const (
	WhoseYours     = "yours"
	WhoseShared    = "shared"
	WhoseWorkspace = "workspace"
)

// ErrInvalidWhose is a list that is not one of the Whose constants.
var ErrInvalidWhose = errors.New("whose is not one of yours, shared, workspace")

// ChatBrowse is what BrowseChats is asked for. The zero value is the first page of the
// caller's own chats.
type ChatBrowse struct {
	// Query is looked for in the title, the issue's identifier and title, and the last message.
	Query string
	// Whose is one of the Whose constants; empty is WhoseYours.
	Whose string
	// Source is an origin, or "routine"; empty is every source.
	Source string
	// FilterPersonality keeps to one assistant: PersonalityID, or Podium when that is empty.
	FilterPersonality bool
	PersonalityID     string
	Limit, Offset     int
	// Admin is as ListChatsScope.Admin.
	Admin bool
	// DeniedPlaybooks are those the caller's roles keep from them: a chat that ran one is
	// neither listed nor counted.
	DeniedPlaybooks []string
}

// ChatCount is how many chats there are of one whose and source: All of them, and those
// Matching the query and the assistant.
type ChatCount struct {
	Whose, Source string
	All, Matching int
}

// ChatPage is one page of chats, how many the whole list holds, and the counts of every
// other choice of whose and source.
type ChatPage struct {
	Chats  []Chat
	Total  int
	Counts []ChatCount
}

// BrowseChats is one page of every chat login can open, most recently active first. all is
// the dev token, as in ListChats.
func (s *Store) BrowseChats(ctx context.Context, login string, all bool, b ChatBrowse) (ChatPage, error) {
	if login == "" && !all {
		return ChatPage{}, errors.New("browse chats: a login is required")
	}
	switch b.Whose {
	case "":
		b.Whose = WhoseYours
	case WhoseYours, WhoseShared, WhoseWorkspace:
	default:
		return ChatPage{}, fmt.Errorf("browse chats: %w: %q", ErrInvalidWhose, b.Whose)
	}
	rows, err := s.q.BrowseChats(ctx, db.BrowseChatsParams{
		Viewer:            login,
		IncludeAll:        all,
		Admin:             b.Admin,
		Query:             strings.TrimSpace(b.Query),
		Whose:             b.Whose,
		Source:            b.Source,
		FilterPersonality: b.FilterPersonality,
		PersonalityID:     b.PersonalityID,
		Denied:            nonNilStrings(b.DeniedPlaybooks),
		PageLimit:         int32(clampLimit(b.Limit)),
		PageOffset:        int32(max(b.Offset, 0)),
	})
	if err != nil {
		return ChatPage{}, fmt.Errorf("browse chats of %s: %w", login, err)
	}
	var page ChatPage
	var ids []string
	for _, r := range rows {
		ids = r.PageIds
		page.Counts = append(page.Counts, ChatCount{
			Whose: r.Whose, Source: r.Source, All: int(r.Chats), Matching: int(r.Matching),
		})
		if r.Whose == b.Whose && (b.Source == "" || r.Source == b.Source) {
			page.Total += int(r.Matching)
		}
	}
	if len(ids) == 0 {
		return page, nil
	}
	byID := make(map[string]Chat, len(ids))
	// A chat of the workspace's that they watch is in their own list, so both may be needed.
	for _, section := range []string{SectionMine, SectionWorkspace} {
		if len(byID) == len(ids) {
			break
		}
		got, _, err := s.ListChats(ctx, login, all, len(ids), "", ListChatsScope{
			Section: section, ExcludeLinear: true, LinearRail: true, Admin: b.Admin, onlyIDs: ids,
		})
		if err != nil {
			return ChatPage{}, err
		}
		for _, c := range got {
			byID[c.ID] = c
		}
	}
	for _, id := range ids {
		if c, ok := byID[id]; ok {
			page.Chats = append(page.Chats, c)
		}
	}
	return page, nil
}
