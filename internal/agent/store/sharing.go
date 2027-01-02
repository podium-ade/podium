package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	db "github.com/podium-ade/podium/internal/agent/store/db"
)

// Phase 5 of docs/agent.md: a chat is shared the way a document is. The
// rules live in SQL (0035_chat_sharing.sql: chat_role, chat_visible_to, chat_unread) so that
// every read agrees; this file is the writes and the typed answers.

// Roles a login has on a chat, from chat_role. The empty string is no access at all.
const (
	RoleOwner  = "owner"
	RoleEditor = "editor"
	RoleViewer = "viewer"
)

// General access: who beyond the named grants may open a chat.
const (
	AccessRestricted = "restricted"
	AccessMembers    = "members"
	AccessLink       = "link"
)

// Why a caller can see a chat, as a list reports it.
const (
	AccessOwner       = "owner"
	AccessParticipant = "participant"
	AccessShared      = "shared"
	AccessWorkspace   = "workspace"
)

// Sections of the chat and session lists. SectionMine is the default: everything in the
// caller's own lists. SectionShared is the part of that somebody else owns. SectionWorkspace
// is what is shared with every member and not already in the caller's lists.
const (
	SectionMine      = ""
	SectionShared    = "shared"
	SectionWorkspace = "workspace"
)

// Granted-by values for a chat_access row that opening the chat wrote, rather than a person.
const (
	GrantedByLink    = "link"
	GrantedByMembers = "members"
	// GrantedByRoutine is a routine's owner let read the pull request's conversation their
	// routine ran in (NoteRoutineReader).
	GrantedByRoutine = "routine"
	// GrantedByAuthor is a pull request's author made an editor of its conversation when a
	// routine ran in it (NotePullRequestAuthors).
	GrantedByAuthor = "author"
)

// ErrNoSuchMember is sharing with a login that has never signed in to Podium. A share is
// only ever with a Podium person: an email nobody has used would be a grant to whoever
// signs in with it later, decided by nobody.
var ErrNoSuchMember = errors.New("that person has not signed in yet")

// ErrInvalidAccess is a role or general-access value the schema does not have.
var ErrInvalidAccess = errors.New("invalid access")

// ErrInvalidSection is a list section that does not exist.
var ErrInvalidSection = errors.New("invalid list section")

func validSection(s string) bool {
	switch s {
	case SectionMine, SectionShared, SectionWorkspace:
		return true
	}
	return false
}

// MayWrite reports whether a role may post in a chat, start a turn in it, rename it, retry
// its deliveries and stop its turns.
func MayWrite(role string) bool { return role == RoleOwner || role == RoleEditor }

// MayRead reports whether a role may open a chat at all.
func MayRead(role string) bool { return role != "" }

// ChatRole is chat_role for one chat and one login: RoleOwner, RoleEditor, RoleViewer or "".
// ErrNotFound when the chat does not exist.
func (s *Store) ChatRole(ctx context.Context, chatID, viewer string) (string, error) {
	role, err := s.q.ChatRole(ctx, db.ChatRoleParams{ID: chatID, Viewer: viewer})
	if noRows(err) {
		return "", fmt.Errorf("%w: chat %s", ErrNotFound, chatID)
	}
	if err != nil {
		return "", fmt.Errorf("read the role of %s on chat %s: %w", viewer, chatID, err)
	}
	return role, nil
}

// ChatGrant is one named grant on a chat, with what the person's own accounts say about them.
type ChatGrant struct {
	Login     string
	Role      string
	GrantedBy string
	GrantedAt time.Time
	Name      string
	Avatar    string
}

// ShareChat grants login a role on a chat, by name. Sharing again replaces the role. A first
// grant notifies them; a change of role does not. The target must have signed in to Podium.
// It reports whether this was a first grant.
func (s *Store) ShareChat(ctx context.Context, chatID, login, role, by string) (bool, error) {
	if role != RoleEditor && role != RoleViewer {
		return false, fmt.Errorf("%w: role %q", ErrInvalidAccess, role)
	}
	ok, err := s.HasWebIdentity(ctx, login)
	if err != nil {
		return false, err
	}
	if !ok {
		return false, fmt.Errorf("%w: %s", ErrNoSuchMember, login)
	}
	inserted, err := s.q.ShareChatWith(ctx, db.ShareChatWithParams{
		ChatID: chatID, Login: login, Role: role, GrantedBy: by, GrantedAt: time.Now().UTC(),
	})
	if err != nil {
		return false, fmt.Errorf("share chat %s with %s: %w", chatID, login, err)
	}
	if inserted {
		if err := s.q.NotifyShare(ctx, db.NotifyShareParams{Login: login, ChatID: chatID, Actor: by}); err != nil {
			return true, fmt.Errorf("notify %s of chat %s: %w", login, chatID, err)
		}
	}
	return inserted, nil
}

// JoinChat writes the access row that opening a chat by link or through members access
// leaves behind, so it is in the opener's lists afterwards. It never changes an existing row.
// It reports whether a row was written.
func (s *Store) JoinChat(ctx context.Context, chatID, login, role, via string) (bool, error) {
	if role != RoleEditor && role != RoleViewer {
		return false, fmt.Errorf("%w: role %q", ErrInvalidAccess, role)
	}
	n, err := s.q.JoinChatAccess(ctx, db.JoinChatAccessParams{
		ChatID: chatID, Login: login, Role: role, GrantedBy: via, GrantedAt: time.Now().UTC(),
	})
	if err != nil {
		return false, fmt.Errorf("join chat %s as %s: %w", chatID, login, err)
	}
	return n > 0, nil
}

// GrantChatEditor makes login an editor of chatID, raising a viewer's row, without notifying
// anybody: it is what a pull request's author is given on its conversation. It reports whether
// a row was written or raised.
func (s *Store) GrantChatEditor(ctx context.Context, chatID, login, via string) (bool, error) {
	n, err := s.q.GrantChatEditor(ctx, db.GrantChatEditorParams{
		ChatID: chatID, Login: login, GrantedBy: via, GrantedAt: time.Now().UTC(),
	})
	if err != nil {
		return false, fmt.Errorf("make %s an editor of chat %s: %w", login, chatID, err)
	}
	return n > 0, nil
}

// UnshareChat removes a named grant. It reports whether there was one. A participant keeps
// what speaking gave them: unsharing is the owner taking back what they handed out, not
// throwing somebody out of a conversation they are in.
func (s *Store) UnshareChat(ctx context.Context, chatID, login string) (bool, error) {
	n, err := s.q.RevokeChatAccess(ctx, db.RevokeChatAccessParams{ChatID: chatID, Login: login})
	if err != nil {
		return false, fmt.Errorf("unshare chat %s with %s: %w", chatID, login, err)
	}
	return n > 0, nil
}

// LeaveChat takes login out of a chat that is not theirs: their grant and their participant
// row. It reports whether anything was removed. Speaking in the chat again rejoins them.
func (s *Store) LeaveChat(ctx context.Context, chatID, login string) (bool, error) {
	n, err := s.q.LeaveChat(ctx, db.LeaveChatParams{ChatID: chatID, Login: login})
	if err != nil {
		return false, fmt.Errorf("leave chat %s as %s: %w", chatID, login, err)
	}
	return n > 0, nil
}

// ListChatAccess is every named grant on a chat, oldest first.
func (s *Store) ListChatAccess(ctx context.Context, chatID string) ([]ChatGrant, error) {
	rows, err := s.q.ListChatAccess(ctx, chatID)
	if err != nil {
		return nil, fmt.Errorf("list who chat %s is shared with: %w", chatID, err)
	}
	out := make([]ChatGrant, 0, len(rows))
	for _, r := range rows {
		out = append(out, ChatGrant{
			Login: r.Login, Role: r.Role, GrantedBy: r.GrantedBy, GrantedAt: r.GrantedAt.UTC(),
			Name: r.Name, Avatar: r.Avatar,
		})
	}
	return out, nil
}

// SetChatGeneralAccess changes who beyond the named grants may open a chat, and as what.
func (s *Store) SetChatGeneralAccess(ctx context.Context, chatID, access, role string) (Chat, error) {
	switch access {
	case AccessRestricted, AccessMembers, AccessLink:
	default:
		return Chat{}, fmt.Errorf("%w: general access %q", ErrInvalidAccess, access)
	}
	if role != RoleEditor && role != RoleViewer {
		return Chat{}, fmt.Errorf("%w: role %q", ErrInvalidAccess, role)
	}
	row, err := s.q.SetChatGeneralAccess(ctx, db.SetChatGeneralAccessParams{
		ID: chatID, GeneralAccess: access, GeneralRole: role,
	})
	if noRows(err) {
		return Chat{}, fmt.Errorf("%w: chat %s", ErrNotFound, chatID)
	}
	if err != nil {
		return Chat{}, fmt.Errorf("set general access of chat %s: %w", chatID, err)
	}
	return chatFromRow(row), nil
}

// RotateChatLinkToken gives a chat a new link secret, which is also how link sharing gets its
// first one. Anybody holding the old link can no longer use it to join; anybody who already
// joined keeps their access row.
func (s *Store) RotateChatLinkToken(ctx context.Context, chatID string) (Chat, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return Chat{}, fmt.Errorf("make a link token: %w", err)
	}
	token := hex.EncodeToString(raw[:])
	row, err := s.q.SetChatLinkToken(ctx, db.SetChatLinkTokenParams{ID: chatID, LinkToken: &token})
	if noRows(err) {
		return Chat{}, fmt.Errorf("%w: chat %s", ErrNotFound, chatID)
	}
	if err != nil {
		return Chat{}, fmt.Errorf("set the link token of chat %s: %w", chatID, err)
	}
	return chatFromRow(row), nil
}

// MarkChatRead moves login's read mark in a chat forward to seq. It never moves it back.
func (s *Store) MarkChatRead(ctx context.Context, chatID, login string, seq uint64) error {
	if err := s.q.MarkChatRead(ctx, db.MarkChatReadParams{
		ChatID: chatID, Login: login, Seq: int64(seq),
	}); err != nil {
		return fmt.Errorf("mark chat %s read for %s: %w", chatID, login, err)
	}
	return nil
}

// Notification kinds.
const (
	NotifyShare   = "share"
	NotifyMention = "mention"
	// NotifyQuestion is a question the assistant asked in a conversation, in the inbox of the
	// person it is asked of until the conversation hears from somebody.
	NotifyQuestion = "question"
	// NotifyReminder is a reminder of the person's that came due (reminders.go). It is the
	// one kind that may have no chat: a reminder set on the Reminders page.
	NotifyReminder = "reminder"
	// NotifyReviewRequest is a pull request that asks for the person's review by name
	// (reviews.go). It has a chat only when Podium has the pull request's conversation and the
	// person may open it.
	NotifyReviewRequest = "review"
)

// Notification is one entry in a person's in-app inbox.
type Notification struct {
	ID        int64
	Kind      string
	ChatID    string
	ChatTitle string
	// ChatOrigin is where the conversation lives (Origin*), empty with no chat.
	ChatOrigin string
	Seq        uint64
	Actor      string
	// Detail is what a routine notice says happened, a question's text, a reminder's note, or a
	// pull request's title.
	Detail string
	// ReminderID is the reminder a reminder notice is of; empty for every other kind.
	ReminderID string
	CreatedAt  time.Time
	Read       bool
	// LinearIdentifier and LinearTitle are the ticket a Linear conversation is about, as the
	// webhooks described it; empty for any other chat.
	LinearIdentifier string
	LinearTitle      string
	// PullRepo ("owner/name") and PullNumber are the pull request a review notice is of.
	PullRepo   string
	PullNumber int
}

// ListNotifications is login's inbox, newest first. A notification for a chat they can no
// longer open is left out.
func (s *Store) ListNotifications(ctx context.Context, login string, unreadOnly bool, limit int) ([]Notification, error) {
	rows, err := s.q.ListNotifications(ctx, db.ListNotificationsParams{
		Login: login, UnreadOnly: unreadOnly, PageLimit: int32(clampLimit(limit)),
	})
	if err != nil {
		return nil, fmt.Errorf("list notifications of %s: %w", login, err)
	}
	out := make([]Notification, 0, len(rows))
	for _, r := range rows {
		out = append(out, Notification{
			ID: r.ID, Kind: r.Kind, ChatID: r.ChatID, ChatTitle: r.ChatTitle, ChatOrigin: r.ChatOrigin, Seq: uint64(r.Seq),
			Actor: r.Actor, Detail: r.Detail, ReminderID: r.ReminderID, CreatedAt: r.CreatedAt.UTC(), Read: r.ReadAt != nil,
			LinearIdentifier: r.LinearIdentifier, LinearTitle: r.LinearTitle,
			PullRepo: r.PullRepo, PullNumber: int(r.PullNumber),
		})
	}
	return out, nil
}

// QuestionDetailChars bounds a question's text in the inbox. The whole question is in the
// conversation; the inbox needs enough of it to answer.
const QuestionDetailChars = 4000

// NotifyQuestion puts a question asked in a chat in login's inbox. While one is open for them
// in that chat, it is replaced instead: one item per person and conversation (0051).
func (s *Store) NotifyQuestion(ctx context.Context, login, chatID string, seq uint64, actor, question string) error {
	login, question = strings.TrimSpace(login), strings.TrimSpace(question)
	if login == "" || chatID == "" || question == "" {
		return nil
	}
	if r := []rune(question); len(r) > QuestionDetailChars {
		question = string(r[:QuestionDetailChars]) + "…"
	}
	if err := s.q.NotifyQuestion(ctx, db.NotifyQuestionParams{
		Login: login, ChatID: chatID, Seq: int64(seq), Actor: actor, Detail: question,
	}); err != nil {
		return fmt.Errorf("put a question in %s's inbox: %w", login, err)
	}
	return nil
}

// HasOpenQuestion is whether a question in chatID still waits on login.
func (s *Store) HasOpenQuestion(ctx context.Context, chatID, login string) (bool, error) {
	open, err := s.q.HasOpenQuestion(ctx, db.HasOpenQuestionParams{ChatID: chatID, Login: login})
	if err != nil {
		return false, fmt.Errorf("read whether chat %s waits on %s: %w", chatID, login, err)
	}
	return open, nil
}

// ResolveQuestions closes every open question in the conversation sourceKey names: it heard
// from somebody, or the task that asked ended. It returns how many it closed.
func (s *Store) ResolveQuestions(ctx context.Context, sourceKey string) (int64, error) {
	if sourceKey == "" {
		return 0, nil
	}
	n, err := s.q.ResolveQuestions(ctx, &sourceKey)
	if err != nil {
		return 0, fmt.Errorf("close the questions in %s: %w", sourceKey, err)
	}
	return n, nil
}

// MarkNotificationsRead marks the listed notifications of login read, or every unread one when
// all is set. All leaves an open question and a
// review request alone: only acting on it, or its own id, closes one. Ids that are somebody else's are ignored. It returns how many changed.
func (s *Store) MarkNotificationsRead(ctx context.Context, login string, ids []int64, all bool) (int64, error) {
	if ids == nil {
		ids = []int64{}
	}
	n, err := s.q.MarkNotificationsRead(ctx, db.MarkNotificationsReadParams{
		Login: login, MarkAll: all, Ids: ids,
	})
	if err != nil {
		return 0, fmt.Errorf("mark notifications of %s read: %w", login, err)
	}
	return n, nil
}

// MemberProfile is one Podium person's display name and avatar, empty when their accounts
// carry none.
func (s *Store) MemberProfile(ctx context.Context, login string) (name, avatar string, err error) {
	row, err := s.q.MemberProfile(ctx, login)
	if err != nil {
		return "", "", fmt.Errorf("read the profile of %s: %w", login, err)
	}
	return row.Name, row.Avatar, nil
}

// MaxBriefReaders is how many people a shared web chat may have for what its messages link — a
// Linear ticket, a Slack thread — to be briefed into its answers by who may see it: each of
// them is asked about each one, and a chat read by more is read by too many to vouch for.
const MaxBriefReaders = 20

// ChatAudience is what ChatReaders reads a web chat's readers from: a *Store, or a fake of one.
type ChatAudience interface {
	GetChat(ctx context.Context, id string) (Chat, error)
	ListChatAccess(ctx context.Context, chatID string) ([]ChatGrant, error)
	ChatParticipants(ctx context.Context, chatID string) ([]ChatParticipant, error)
}

// ChatReaders is everybody who can read a web chat by name: its owner, everybody it is shared
// with, and everybody who took part. nil, with no error, is a chat whose readers cannot be
// named: one open to every member or to anybody with its link, one with no owner, or one with
// a participant who is not a Podium person. An admin or owner of Podium reads every chat too;
// what is briefed into an answer by who may see it treats them as able to see everything.
// The list may repeat a login.
func ChatReaders(ctx context.Context, st ChatAudience, chatID string) ([]string, error) {
	chat, err := st.GetChat(ctx, chatID)
	if err != nil {
		return nil, err
	}
	if chat.Login == "" || (chat.GeneralAccess != "" && chat.GeneralAccess != AccessRestricted) {
		return nil, nil
	}
	out := []string{chat.Login}
	grants, err := st.ListChatAccess(ctx, chatID)
	if err != nil {
		return nil, err
	}
	for _, g := range grants {
		out = append(out, g.Login)
	}
	people, err := st.ChatParticipants(ctx, chatID)
	if err != nil {
		return nil, err
	}
	for _, p := range people {
		if p.Login == "" {
			return nil, nil
		}
		out = append(out, p.Login)
	}
	return out, nil
}
