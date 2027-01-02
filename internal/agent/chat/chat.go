// Package chat is the web chat: the third conductor.Source, and the only one whose
// conversation Podium itself holds.
//
// Slack has threads and Linear has issues; a browser has nothing, so the chats and
// chat_messages tables ARE the conversation. What a turn is handed as history, what a
// reload renders and what the chat list shows all come out of them — including what a task
// said on its way to an answer, which is stored under its own role. The one thing that is
// not a row is the placeholder: that is the conductor announcing a turn, and the running
// indicator is where it belongs.
//
// Everything in a chat is content. A human wrote the user messages and a task wrote the
// assistant and progress ones; this package stores and relays them all and interprets none.
package chat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
)

// ErrPersonalityGone is what Send returns when the assistant this chat was bound to
// has been deleted, or no longer belongs to the chat's owner. The message is not stored.
// The sentence is the product copy, and the chat client matches it exactly.
//
//nolint:revive,staticcheck // user-facing copy, including the capital and the period
var ErrPersonalityGone = errors.New("That assistant was deleted.")

// ErrViewOnly is a send, or another write, from somebody a chat was shared with as a viewer.
// They can see the chat, so unlike a chat they cannot see it is not reported as missing.
var ErrViewOnly = errors.New("you have view access to this chat")

// eventBuffer is how many inbound messages may be waiting for the turn loop. One human
// typing cannot outrun this, and a full channel makes Send block rather than lose a
// message.
const eventBuffer = 32

// Store is the part of the conductor's database this source reads and writes. It is an
// interface so the source is testable without Postgres, and so it is visible exactly which
// operations the chat needs — a source touching the store at all is a departure from
// the Slack and Linear sources, and it is the point: there is nowhere else for a web
// conversation to live.
type Store interface {
	GetChat(ctx context.Context, id string) (store.Chat, error)
	AppendChatMessage(ctx context.Context, msg store.ChatMessage) (store.ChatMessage, error)
	ListChatMessages(ctx context.Context, chatID string, fromSeq uint64) ([]store.ChatMessage, error)
	// GetChatMessage re-reads one message whose deliveries changed (DeliveryChanged).
	GetChatMessage(ctx context.Context, chatID string, seq uint64) (store.ChatMessage, error)
	AttachToLastAssistantMessage(
		ctx context.Context, chatID string, file store.ChatAttachment,
	) (store.ChatMessage, error)
	ChatTurnRunning(ctx context.Context, chatID string) (bool, error)
	SetChatChoice(ctx context.Context, id string, c store.ChatChoice) (store.Chat, error)
	SetChatTitle(ctx context.Context, id, title string) (store.Chat, error)
	LinkChatPullRequest(ctx context.Context, pr store.ChatPullRequest) (bool, error)
	AttachChatPullRequest(ctx context.Context, pr store.ChatPullRequest) (store.ChatPullRequest, error)
	DetachChatPullRequest(ctx context.Context, chatID, url string) error
	ListChatPullRequests(ctx context.Context, chatID string) ([]store.ChatPullRequest, error)
	// GetPersonality reads the voice a chat is bound to. The caller treats a missing
	// row, and a row owned by somebody else, as a deleted assistant.
	GetPersonality(ctx context.Context, id string) (store.Personality, error)

	// The multiplayer half (phase 4). RecordChatMessage stores a web message with whether it
	// was put to Podium; ChatRole is who may write the chat (phase 5: its owner and its
	// editors — a viewer reads only); AddChatParticipant and
	// MarkChatMultiplayer are how a chat learns it has more than one person in it; and the
	// queue is what a send that waits behind a running turn reports.
	RecordChatMessage(ctx context.Context, msg store.ChatMessage) (store.ChatMessage, bool, error)
	ChatRole(ctx context.Context, chatID, viewer string) (string, error)
	AddChatParticipant(ctx context.Context, chatID, login, via string, at time.Time) (bool, error)
	MarkChatMultiplayer(ctx context.Context, chatID string) (store.Chat, bool, error)
	ListQueuedTurnsForChat(ctx context.Context, chatID string) ([]store.QueuedTurn, error)
}

// QuestionStore is the optional half of Store that says whether a conversation waits on a
// question, and whom it was asked of: for a Linear ticket's its issue says (answersQuestion), for
// a web chat the open question in that person's inbox (asked). A store without it never takes a
// message as an answer.
type QuestionStore interface {
	GetLinearIssue(ctx context.Context, sourceKey string) (store.LinearIssue, error)
	HasOpenQuestion(ctx context.Context, chatID, login string) (bool, error)
}

// Options is what a Source needs.
type Options struct {
	Store Store
	// DisplayName is the bot's name, used as the author of its own transcript entries.
	DisplayName string
	// Brand, when set, is what this deployment is called right now. The composer offers it as the
	// mention that starts a turn, so a multiplayer message that names it is put to the bot. It is a
	// func because an admin can rename the deployment while the process runs.
	Brand func(ctx context.Context) string
	// UIURL is the web UI as a HUMAN reaches it. It becomes the deep link in the brief and
	// in a retained memory's provenance; a chat memory with no URL is a chip that goes
	// nowhere.
	UIURL  string
	Logger *slog.Logger
	// Bus, when set, relays this chat's live frames to and from the other conductors that
	// share the database (Relay). Store must then also be a RelayStore. Unset is one
	// conductor's in-process fan-out, which is all a single conductor needs.
	Bus Bus
	// PlacedWait is how long Send waits for the conductor to say where a message went
	// (InboundEvent.Placed) before it answers with its own estimate. Zero is
	// DefaultPlacedWait; negative does not wait, for a consumer that never places messages.
	PlacedWait time.Duration
}

// SendRequest is one human message arriving from the browser.
type SendRequest struct {
	ChatID string
	// Login is the caller, as podium-server asserted it. It owns the chat and authors the
	// message.
	Login string
	Text  string
	// Override is the composer's model picker: what ANSWERS this message. Empty everywhere
	// means this chat has not picked. A personal assistant's stored model fills that gap;
	// a Podium chat, and a voice that names no model, leave it empty so the turn follows
	// the profile.
	//
	// It does not reach a task the turn delegates: that runs on its playbook's model. "Answer
	// me on Grok" is about the conversation, not about how a container does its job.
	Override profiles.Override
}

// live is what this process knows about a chat that the database does not know yet.
type live struct {
	// busy is set the instant a message is accepted and cleared when the turn's outcome
	// lands. It closes the window between Send returning and the conductor writing the
	// turn row: without it two sends milliseconds apart would both be accepted and the
	// second would be queued rather than refused.
	busy bool
	// spoke records whether anything durable has been stored since this turn started, so a
	// failure with no words of its own still leaves something behind for a reload.
	spoke bool
	// awaiting is true while an interactive turn has asked a question and is waiting for
	// a reply. Send is allowed then: the text is injected into the running task.
	awaiting bool
	// held is a routine's scheduled run going in this chat, whose output is held until it
	// ends (routine.go). Nil otherwise.
	held *held
}

// Source is the chat as the conductor sees it: a conductor.Source like any other.
type Source struct {
	store  Store
	bcast  *Broadcaster
	name   string
	uiURL  string
	brand  func(ctx context.Context) string
	logger *slog.Logger
	// placed is Options.PlacedWait, defaulted.
	placed time.Duration
	events chan conductor.InboundEvent
	relay  *Relay

	mu   sync.Mutex
	live map[string]*live
	// relayer posts what a person says in a Linear issue's conversation to the issue
	// (conductor/relay.go). The conductor hands itself over; nil relays nothing.
	relayer conductor.Relayer
}

// SetRelayer implements the conductor's relaySetter.
func (s *Source) SetRelayer(r conductor.Relayer) {
	s.mu.Lock()
	s.relayer = r
	s.mu.Unlock()
}

// relayTimeout bounds posting one person's message to a Linear issue, which happens off the
// send: the outbox retries what this first attempt does not land.
const relayTimeout = 30 * time.Second

// relayToIssue posts a person's message in a Linear issue's conversation to the issue as
// theirs, off the request. Every other chat's messages stay in Podium.
func (s *Source) relayToIssue(ctx context.Context, chat store.Chat, msg store.ChatMessage) {
	if kind, _ := store.LinearKind(chat.SourceKey); kind != store.LinearKindIssue {
		return
	}
	s.mu.Lock()
	r := s.relayer
	s.mu.Unlock()
	if r == nil {
		return
	}
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), relayTimeout)
	go func() {
		defer cancel()
		r.RelayMessage(rctx, chat.ID, msg)
	}()
}

var _ conductor.Source = (*Source)(nil)

// New returns a chat source. It has no loop of its own to run: a browser calling
// SendChatMessage is what delivers an event.
func New(opts Options) (*Source, error) {
	if opts.Store == nil {
		return nil, errors.New("chat: a store is required")
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	src := &Source{
		store:  opts.Store,
		bcast:  NewBroadcaster(),
		name:   opts.DisplayName,
		brand:  opts.Brand,
		uiURL:  strings.TrimSuffix(opts.UIURL, "/"),
		logger: logger,
		events: make(chan conductor.InboundEvent, eventBuffer),
		live:   map[string]*live{},
		placed: opts.PlacedWait,
	}
	if src.placed == 0 {
		src.placed = DefaultPlacedWait
	}
	if opts.Bus != nil {
		rs, ok := opts.Store.(RelayStore)
		if !ok {
			return nil, errors.New("chat: a relay needs a store that can re-read a message")
		}
		src.relay = NewRelay(src.bcast, opts.Bus, rs, logger)
	}
	return src, nil
}

// RunRelay carries live frames to and from the other conductors until ctx ends. It returns
// at once when no Bus was configured.
func (s *Source) RunRelay(ctx context.Context) error {
	if s.relay == nil {
		return nil
	}
	return s.relay.Run(ctx)
}

// Kind implements conductor.Source. It is "chat", not "dev": the two share the brief's
// source.kind and nothing else, and a turn only retains a memory when the kind is a real
// one (step 19).
func (s *Source) Kind() string { return conductor.SourceChat }

// Events implements conductor.Source.
func (s *Source) Events() <-chan conductor.InboundEvent { return s.events }

// Subscribe starts watching one chat's live frames.
func (s *Source) Subscribe(ctx context.Context, chatID string) *Subscriber {
	return s.bcast.Subscribe(ctx, chatID)
}

// Subscribers is how many browsers are watching one chat. Tests read it; nothing else does.
func (s *Source) Subscribers(chatID string) int { return s.bcast.Subscribers(chatID) }

// Mirrored implements conductor.MirrorWatcher: a row the conductor wrote into a mirrored
// thread reaches whoever has that chat open, exactly as this source's own rows do.
func (s *Source) Mirrored(chatID string, msg store.ChatMessage) {
	s.bcast.Publish(chatID, Frame{Kind: FrameMessage, Message: msg})
}

// DeliveryChanged implements conductor.DeliveryWatcher: one of a message's deliveries to
// Slack or GitHub landed, failed for good, or was put back in the queue. The message is read
// again — with its deliveries, which the store attaches — and sent under its own seq, which a
// client replaces rather than appends. A watcher on another conductor gets it through the
// relay, which reads the same row.
func (s *Source) DeliveryChanged(chatID string, seq uint64) {
	if !s.bcast.watched(chatID) && !s.bcast.relaying() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	msg, err := s.store.GetChatMessage(ctx, chatID, seq)
	if err != nil {
		s.logger.WarnContext(ctx, "reading a message whose delivery changed failed",
			"chat_id", chatID, "seq", seq, "error", err)
		return
	}
	s.bcast.Publish(chatID, Frame{Kind: FrameMessage, Message: msg})
}

// URL is the deep link to one chat, as a human reaches it. Empty when no UI URL is known.
func (s *Source) URL(chatID string) string {
	if s.uiURL == "" {
		return ""
	}
	return s.uiURL + "/agent/chat/" + chatID
}

// SendResult is what a send did: the stored message, whether it was put to Podium, and how
// many turns are ahead of it when it was.
type SendResult struct {
	Message store.ChatMessage
	// Addressed is false for a message in a multiplayer chat that did not tag Podium: it is
	// the conversation around the bot, recorded and never a turn.
	Addressed bool
	// Ahead is how many turns run before this one, as the conductor placed it: the turn in
	// flight and the turns queued ahead of it. Zero means it is being answered now. Only when
	// the conductor does not say within Options.PlacedWait is it the estimate the send made itself,
	// which the queue frame corrects.
	Ahead int
}

// Send stores one human message and, when it is put to Podium, starts or queues a turn on it.
//
// Who may send is who may write the chat: its owner and everybody who has taken part in it
// (decision 7 keeps a shared personal assistant's chat writable by them too). Nothing is
// refused for a turn being in flight any more: a message sent while one runs is a turn of its
// own, queued in order, and run as its sender (conductor/queue.go). A mirrored conversation
// can be written here too, and stays one-way — the message and its answer live in Podium and
// are never posted to Slack or GitHub (decision 18). A Linear issue's conversation is the
// exception (0049): the message is posted to the issue as its author's, and so is its answer.
func (s *Source) Send(ctx context.Context, req SendRequest) (store.ChatMessage, error) {
	res, err := s.SendMessage(ctx, req)
	return res.Message, err
}

// SendMessage is Send, reporting what the send did.
func (s *Source) SendMessage(ctx context.Context, req SendRequest) (SendResult, error) {
	if req.ChatID == "" {
		return SendResult{}, errors.New("send: a chat id is required")
	}
	if strings.TrimSpace(req.Text) == "" {
		return SendResult{}, errors.New("send: a message needs some text")
	}
	chat, err := s.store.GetChat(ctx, req.ChatID)
	if err != nil {
		return SendResult{}, err
	}
	if err := s.mayWrite(ctx, chat, req.Login); err != nil {
		return SendResult{}, err
	}
	personalityName, personalityPrompt, personalityModel, err := s.personalityFor(ctx, chat)
	if err != nil {
		return SendResult{}, err
	}
	// An empty composer choice means this voice's default. A Podium chat, and a voice
	// that names no model of its own, leave it empty so the turn follows Podium.
	override := req.Override
	if override.Empty() {
		override = personalityModel
	}

	// A chat with one person in it answers everything they say, as it always has. Once it is
	// multiplayer a message has to tag Podium (or the chat's assistant), the way it would in
	// Slack (decision 33).
	//
	// The assistant answers to its name and to the display name the chat was opened with, which
	// is the one a participant who does not own it can see (and the one the composer inserts).
	//
	// In a Linear ticket's conversation that waits on a question, the person it was asked of
	// answers it without naming anybody: what they send is put to Podium (answersQuestion). The
	// inbox's reply box sends here, so answering there is the same as answering in the chat. A
	// web chat with several people in it takes the asked person's answer the same way.
	answering := s.answersQuestion(ctx, chat, req.Login)
	addressed := !chat.Multiplayer || answering || s.asked(ctx, chat, req.Login) || MentionsPodium(req.Text, personalityName) ||
		(chat.PersonalityDisplay != "" && MentionsPodium(req.Text, chat.PersonalityDisplay)) ||
		s.mentionsBrand(ctx, req.Text)

	now := time.Now().UTC()
	// A message for Podium sent while it is answering — or while others already wait — is
	// QUEUED, the way other chat clients queue: it waits in the session's turn queue, out of
	// the transcript, where everybody in the chat sees it (the queue frame), and goes into the
	// record when its turn starts (RecordHeld). Recorded now, it would sit in the middle of
	// the answer it is waiting for. Talk between people, and anything said to an idle chat,
	// is recorded at once as it always was.
	ahead := 0
	if addressed {
		ahead = s.ahead(ctx, req.ChatID)
	}
	// A task that asked a question is waiting for exactly this: the answer goes in now.
	// So is an answer to a question asked in a Linear ticket's conversation, whichever surface
	// asked it: the turn that asked is the one in progress, waiting for it.
	held := addressed && ahead > 0 && !s.awaiting(req.ChatID) && !answering
	var msg store.ChatMessage
	if !held {
		msg, err = s.record(ctx, chat, req.Login, req.Text, now, addressed)
		if err != nil {
			return SendResult{}, err
		}
	}
	s.joined(ctx, chat, req.Login)
	s.remember(ctx, chat, req)
	if !addressed {
		return SendResult{Message: msg}, nil
	}
	s.markBusy(req.ChatID)

	// No playbook travels with a chat message. The assistant answers it, and the playbooks
	// are what that turn delegates to — one per piece of work, decided by the turn.
	//
	// The session is the chat's own: chat:<id> for a web chat, and for a mirrored one the
	// Slack thread or pull request it is the record of, so the message queues behind that
	// conversation's turns and its turn reads the whole of it. Ref is the chat either way,
	// which is what keeps the answer in the web chat.
	sourceKey := chat.SourceKey
	if sourceKey == "" {
		sourceKey = store.ChatSourceKey(req.ChatID)
	}
	ev := conductor.InboundEvent{
		SourceKind:        conductor.SourceChat,
		SourceKey:         sourceKey,
		Ref:               req.ChatID,
		Author:            req.Login,
		Login:             req.Login,
		Text:              req.Text,
		TS:                now,
		URL:               s.URL(req.ChatID),
		Override:          override,
		BriefKind:         conductor.SourceChat,
		PersonalityName:   personalityName,
		PersonalityPrompt: personalityPrompt,
		Mentioned:         true,
		ChatID:            req.ChatID,
		ChatSeq:           msg.Seq,
		Held:              held,
	}
	where := make(chan int, 1)
	ev.Placed = func(n int) {
		select {
		case where <- n:
		default:
		}
	}
	select {
	case s.events <- ev:
	case <-ctx.Done():
		// Nothing is going to answer it, so the composer must not stay busy. A message that
		// was stored will be in the next turn's transcript; a held one was not stored, and
		// the error says so.
		s.release(req.ChatID)
		return SendResult{}, fmt.Errorf("send to chat %s: %w", req.ChatID, ctx.Err())
	}
	// The conductor says where the message went once it has queued it or handed it to the
	// turn answering this person — normally within milliseconds. A conductor that is slow to
	// get to it leaves the estimate standing; the queue frame corrects that.
	if s.placed > 0 {
		wait := time.NewTimer(s.placed)
		defer wait.Stop()
		select {
		case n := <-where:
			ahead = n
		case <-wait.C:
		case <-ctx.Done():
		}
	}
	return SendResult{Message: msg, Addressed: true, Ahead: ahead}, nil
}

// record writes one message a person sent from the web into chat's record and tells every
// screen showing it.
func (s *Source) record(
	ctx context.Context, chat store.Chat, login, text string, ts time.Time, addressed bool,
) (store.ChatMessage, error) {
	// A chat with more than one person in it names who said what on every message, the way
	// a mirrored thread does. A chat with one person leaves it empty: the reader is the asker.
	author := ""
	if chat.Multiplayer {
		author = login
	}
	msg, _, err := s.store.RecordChatMessage(ctx, store.ChatMessage{
		ChatID: chat.ID,
		Role:   store.RoleUser,
		Text:   text,
		TS:     ts,
		Author: author,
		// Who typed it: a chat's record names its author on every message, because from
		// phase 4 a chat may have more than one person in it.
		AuthorLogin: login,
		Via:         store.ViaWeb,
		Addressed:   addressed,
		Mentions:    MentionedLogins(text),
	})
	if err != nil {
		return store.ChatMessage{}, err
	}
	s.bcast.Publish(chat.ID, Frame{Kind: FrameMessage, Message: msg})
	s.relayToIssue(ctx, chat, msg)
	return msg, nil
}

// RecordHeld implements conductor.HeldRecorder: a message that waited in the turn queue goes
// into the record as its turn starts. It keeps the time it was sent.
func (s *Source) RecordHeld(ctx context.Context, ev *conductor.InboundEvent) error {
	if !ev.Held {
		return nil
	}
	chat, err := s.store.GetChat(ctx, ev.ChatID)
	if err != nil {
		return fmt.Errorf("record a queued message in chat %s: %w", ev.ChatID, err)
	}
	ts := ev.TS
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	msg, err := s.record(ctx, chat, ev.Login, ev.Text, ts, true)
	if err != nil {
		return err
	}
	ev.ChatSeq = msg.Seq
	ev.Held = false
	return nil
}

// answersQuestion reports whether login is who the open question in chat's Linear ticket
// conversation was asked of (linear_issues.asked_of, 0048). A conversation that waits on
// nobody, or on somebody else, and any other chat, is not answered this way. A read that fails
// is no answer: the message is then what it would otherwise have been.
func (s *Source) answersQuestion(ctx context.Context, chat store.Chat, login string) bool {
	if login == "" || !store.IsLinearConversation(chat.SourceKey) {
		return false
	}
	qs, ok := s.store.(QuestionStore)
	if !ok {
		return false
	}
	li, err := qs.GetLinearIssue(ctx, chat.SourceKey)
	if err != nil {
		return false
	}
	return li.AskedAt != nil && li.AskedOf != "" && li.AskedOf == login
}

// asked reports whether a question is open for login in a web chat. Unlike answersQuestion it only
// says the message is Podium's: whether a task is waiting for it now is awaiting's to say.
func (s *Source) asked(ctx context.Context, chat store.Chat, login string) bool {
	if login == "" || !strings.HasPrefix(chat.SourceKey, store.ChatSourceKeyPrefix) {
		return false
	}
	qs, ok := s.store.(QuestionStore)
	if !ok {
		return false
	}
	open, err := qs.HasOpenQuestion(ctx, chat.ID, login)
	return err == nil && open
}

// DefaultPlacedWait is how long Send waits to hear where its message went before it answers
// with its own estimate instead.
const DefaultPlacedWait = time.Second

// mayWrite answers whether login may send in chat: ErrViewOnly for somebody who may only
// read it, and ErrNotFound for somebody who may not even do that — the existence of a chat
// the caller cannot see is itself something they have no business learning. The owner is
// answered from the row; everybody else from chat_role (0035), which makes an editor of a
// participant and of whoever it was shared with as one.
func (s *Source) mayWrite(ctx context.Context, chat store.Chat, login string) error {
	if login == "" || chat.DeletedAt != nil {
		// A deleted mirrored chat (0036) is nobody's to write, its owner included.
		return fmt.Errorf("%w: chat %s", store.ErrNotFound, chat.ID)
	}
	if chat.Login != "" && chat.Login == login {
		return nil
	}
	role, err := s.store.ChatRole(ctx, chat.ID, login)
	if err != nil {
		s.logger.WarnContext(ctx, "checking who may write a chat failed", "chat_id", chat.ID, "error", err)
		return fmt.Errorf("%w: chat %s", store.ErrNotFound, chat.ID)
	}
	switch {
	case store.MayWrite(role):
		return nil
	case store.MayRead(role):
		return fmt.Errorf("%w: chat %s", ErrViewOnly, chat.ID)
	default:
		return fmt.Errorf("%w: chat %s", store.ErrNotFound, chat.ID)
	}
}

// joined makes the sender a participant of the chat, and the chat multiplayer once a second
// human is in it. The moment it becomes multiplayer is announced in the thread, once.
func (s *Source) joined(ctx context.Context, chat store.Chat, login string) {
	if _, err := s.store.AddChatParticipant(ctx, chat.ID, login, store.JoinedWeb, time.Now().UTC()); err != nil {
		s.logger.WarnContext(ctx, "recording a chat's participant failed", "chat_id", chat.ID, "error", err)
		return
	}
	if chat.Multiplayer {
		return
	}
	s.Multiplayer(ctx, chat.ID, "")
}

// Multiplayer makes a chat multiplayer, if it is not yet and has a second human in it (a
// share alone does not, nor does a bot). The call that changes it posts the notice that says
// so; who, when the caller knows it, is the person whose arrival made it so.
func (s *Source) Multiplayer(ctx context.Context, chatID, who string) {
	updated, changed, err := s.store.MarkChatMultiplayer(ctx, chatID)
	if err != nil {
		s.logger.WarnContext(ctx, "marking a chat multiplayer failed", "chat_id", chatID, "error", err)
		return
	}
	if !changed {
		return
	}
	app := s.appName(ctx)
	text := "More than one person is in this chat now — " + app + " only answers when mentioned."
	if who != "" {
		text = who + " is in this chat too now — " + app + " only answers when mentioned."
	}
	notice, err := s.store.AppendChatMessage(ctx, store.ChatMessage{
		ChatID: chatID,
		Role:   store.RoleNotice,
		Text:   text,
		TS:     time.Now().UTC(),
	})
	if err != nil {
		s.logger.WarnContext(ctx, "announcing that a chat is multiplayer failed", "chat_id", chatID, "error", err)
	} else {
		s.bcast.Publish(chatID, Frame{Kind: FrameMessage, Message: notice})
	}
	s.bcast.Publish(chatID, Frame{Kind: FrameChat, Chat: updated})
}

// ChatChanged re-reads a chat and shows the row to every screen watching it, here and on the
// other conductors: a share, an unshare, a change of general access (phase 5). Each stream
// works out its own viewer's role from it, and one that has lost access ends.
//
// A chat that is no longer there — a web chat its owner deleted — is shown as a tombstone, so
// a stream watching it ends instead of waiting for a frame that never comes.
func (s *Source) ChatChanged(ctx context.Context, chatID string) {
	c, err := s.store.GetChat(ctx, chatID)
	if errors.Is(err, store.ErrNotFound) {
		s.bcast.Publish(chatID, Frame{Kind: FrameChat, Chat: Tombstone(chatID)})
		return
	}
	if err != nil {
		s.logger.WarnContext(ctx, "re-reading a changed chat failed", "chat_id", chatID, "error", err)
		return
	}
	s.bcast.Publish(chatID, Frame{Kind: FrameChat, Chat: c})
}

// Tombstone is the row a chat frame carries for a chat that no longer exists: deleted, so
// every role worked out from it is none.
func Tombstone(chatID string) store.Chat {
	now := time.Now().UTC()
	return store.Chat{ID: chatID, DeletedAt: &now}
}

// ahead is how many turns run before a message sent now: the one in flight, and the queue.
func (s *Source) ahead(ctx context.Context, chatID string) int {
	n := 0
	if running, err := s.Running(ctx, chatID); err == nil && running {
		n++
	}
	if q, err := s.store.ListQueuedTurnsForChat(ctx, chatID); err == nil {
		n += len(q)
	}
	return n
}

// QueueChanged implements conductor.QueueWatcher: the turns waiting in this chat's session
// moved, and every screen showing the chat redraws its queue. A watcher on another conductor
// gets it through the relay, which reads the same rows.
func (s *Source) QueueChanged(chatID string) {
	if !s.bcast.watched(chatID) && !s.bcast.relaying() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	q, err := s.store.ListQueuedTurnsForChat(ctx, chatID)
	if err != nil {
		s.logger.WarnContext(ctx, "reading a chat's turn queue failed", "chat_id", chatID, "error", err)
		return
	}
	s.bcast.Publish(chatID, Frame{Kind: FrameQueue, Queue: q})
}

// personalityFor loads the voice a chat is bound to. A Podium chat has none, and the
// returned strings are empty. A missing voice, or one owned by somebody else, refuses
// the send before a message is stored.
func (s *Source) personalityFor(ctx context.Context, chat store.Chat) (string, string, profiles.Override, error) {
	if chat.PersonalityID == "" {
		return "", "", profiles.Override{}, nil
	}
	p, err := s.store.GetPersonality(ctx, chat.PersonalityID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && p.Login != chat.Login) {
		return "", "", profiles.Override{}, ErrPersonalityGone
	}
	if err != nil {
		return "", "", profiles.Override{}, err
	}
	return p.Name, p.Instructions, profiles.Override{Agent: p.Agent, Model: p.Model, Effort: p.Effort}, nil
}

// remember records what this message was answered on and names the chat from its first
// query.
//
// The choice is NOT first-wins: a person may change model mid-conversation, and the row
// follows the latest message so the composer opens on it next time rather than making them
// pick again. The title still is: one is chosen once, and a title the caller supplied at
// create is left alone.
func (s *Source) remember(ctx context.Context, chat store.Chat, req SendRequest) {
	choice := store.ChatChoice{
		Agent:  req.Override.Agent,
		Model:  req.Override.Model,
		Effort: req.Override.Effort,
	}
	if choice != chat.ChatChoice {
		updated, err := s.store.SetChatChoice(ctx, req.ChatID, choice)
		if err != nil {
			s.logger.WarnContext(ctx, "recording what a chat is answered on failed; "+
				"the next message will need it picked again",
				"chat_id", req.ChatID, "error", err)
		} else {
			chat = updated
		}
	}
	if chat.AutoTitle && chat.Title == store.DefaultChatTitle {
		if title := TitleFromQuery(req.Text); title != "" {
			updated, err := s.store.SetChatTitle(ctx, req.ChatID, title)
			if err != nil {
				s.logger.WarnContext(ctx, "naming the chat from its first query failed",
					"chat_id", req.ChatID, "error", err)
			} else {
				chat = updated
			}
		}
	}
	s.bcast.Publish(req.ChatID, Frame{Kind: FrameChat, Chat: chat})
}

// SetAutoTitle is the model-written name of a chat, applied only while AutoTitle is still
// true. The first turn writes ChatTitleArtifact; the conductor reads it and calls this.
//
// A pull request's conversation is named by its pull request ("#42: Fix login"), and the review
// source keeps it so: a turn in it — a routine's run that opened it, a web message — never
// renames it.
func (s *Source) SetAutoTitle(ctx context.Context, ref, title string) error {
	title = SanitizeTitle(title)
	if title == "" {
		return nil
	}
	if c, err := s.store.GetChat(ctx, ref); err == nil && store.IsGitHubConversation(c.SourceKey) {
		return nil
	}
	chat, err := s.store.SetChatTitle(ctx, ref, title)
	if err != nil {
		return err
	}
	s.bcast.Publish(ref, Frame{Kind: FrameChat, Chat: chat})
	return nil
}

// Running reports whether a turn of this chat is in flight, from both halves of the story:
// what this process is about to do and what the database says was left running by a process
// that died.
func (s *Source) Running(ctx context.Context, chatID string) (bool, error) {
	s.mu.Lock()
	busy := s.live[chatID] != nil && s.live[chatID].busy
	s.mu.Unlock()
	if busy {
		return true, nil
	}
	return s.store.ChatTurnRunning(ctx, chatID)
}

// markBusy records that a turn of this chat is about to start or wait, so Running answers
// true in the window before the conductor writes the turn row.
func (s *Source) markBusy(chatID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.live[chatID]
	if st == nil {
		st = &live{}
		s.live[chatID] = st
	}
	if !st.busy {
		// A message queued behind a turn in flight must not reset what that turn has said.
		st.spoke = false
	}
	st.busy = true
}

// release gives the slot back. Called on every way a turn can end, including the ways that
// never reach a task.
func (s *Source) release(chatID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.live[chatID]; st != nil {
		st.busy = false
		st.awaiting = false
	}
}

func (s *Source) awaiting(chatID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.live[chatID] != nil && s.live[chatID].awaiting
}

// Awaiting reports whether this chat is parked on a human reply, so a browser that
// reconnects can enable the composer instead of treating the turn as busy.
func (s *Source) Awaiting(chatID string) bool {
	return s.awaiting(chatID)
}

func (s *Source) setAwaiting(chatID string, on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.live[chatID]
	if st == nil {
		st = &live{}
		s.live[chatID] = st
	}
	st.awaiting = on
}

// noteSpoke records that something durable was stored for the turn in flight.
func (s *Source) noteSpoke(chatID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.live[chatID]; st != nil {
		st.spoke = true
	}
}

// tookSpoke reports whether anything durable was stored for this turn.
func (s *Source) tookSpoke(chatID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.live[chatID] != nil && s.live[chatID].spoke
}

// FetchTranscript implements conductor.Source: the questions and answers, oldest first. The
// brief's 96 KiB cap is what truncates a long one, oldest entry first (step 17).
func (s *Source) FetchTranscript(ctx context.Context, ref string) ([]conductor.BriefEntry, error) {
	chat, err := s.store.GetChat(ctx, ref)
	if err != nil {
		return nil, err
	}
	msgs, err := s.store.ListChatMessages(ctx, ref, 0)
	if err != nil {
		return nil, err
	}
	out := make([]conductor.BriefEntry, 0, len(msgs))
	for _, m := range msgs {
		// A turn's own half-finished thoughts are not history. They are in the transcript a
		// human reads, and leaving them out of this one keeps the brief's cap for the
		// questions and answers it is meant to carry.
		if m.Role == store.RoleProgress || m.Role == store.RoleActivity || m.Role == store.RoleNotice {
			continue
		}
		author := chat.Login
		if m.AuthorLogin != "" {
			// A chat may have more than one person in it (phase 4).
			author = m.AuthorLogin
		}
		if m.Role == store.RoleAssistant {
			author = s.name
		}
		out = append(out, conductor.BriefEntry{
			Role:   m.Role,
			Author: author,
			TS:     conductor.BriefTimestamp(m.TS),
			Text:   m.Text,
		})
	}
	return out, nil
}

// Post implements conductor.Source.
//
// Everything said is a row, progress included: a conversation Podium holds itself has
// nowhere else to keep it. Every row carries out.TaskID, which is empty for the assistant's
// own words and set for a delegated task's — the only thing that tells them apart once they
// are both lines in the same transcript.
func (s *Source) Post(ctx context.Context, ref string, out conductor.Outbound) (string, error) {
	if out.Type == conductor.OutProgress {
		// A progress message has no id, but the turn loop edits whatever Post returned, so
		// it needs something non-empty to hold on to.
		return progressMessageID, s.progress(ctx, ref, out)
	}
	msg, err := s.store.AppendChatMessage(ctx, store.ChatMessage{
		ChatID: ref,
		Role:   store.RoleAssistant,
		Text:   out.Text,
		TS:     time.Now().UTC(),
		TaskID: out.TaskID,
	})
	if err != nil {
		return "", err
	}
	s.noteSpoke(ref)
	if out.Type == conductor.OutFailure {
		// The conductor posts its own plain-words failure before it reacts, and this is
		// it. Releasing the slot here means a chat whose turn died before the turn row was
		// finished is usable again immediately; the store's own check still refuses a send
		// while that row says running.
		s.release(ref)
	}
	s.bcast.Publish(ref, Frame{Kind: FrameMessage, Message: msg})
	return strconv.FormatUint(msg.Seq, 10), nil
}

// progressMessageID is the id Post returns for a progress line. There is nothing to
// address: an edit appends rather than replaces, so the id is only a handle the turn loop
// needs to be non-empty.
const progressMessageID = "progress"

// Edit implements conductor.Source.
//
// The turn loop edits its placeholder to show the newest progress. A chat has no
// placeholder to edit — the running indicator is not a message — so each edit is another
// line in the transcript, which is what makes the trail readable after the fact instead of
// only while somebody was watching.
func (s *Source) Edit(ctx context.Context, ref, _ string, out conductor.Outbound) error {
	return s.progress(ctx, ref, out)
}

// progress relays one work-in-progress line, as a message with its own role.
//
// The placeholder is the exception: it is the conductor saying it has started, not a word
// from the task, and React already published the same news as a status frame — so it stays
// ephemeral and the running indicator is what shows it. The prefix goes too: it marks a
// work-in-progress line where nothing else can, and this chat styles the difference.
func (s *Source) progress(ctx context.Context, ref string, out conductor.Outbound) error {
	if out.Text == conductor.Placeholder {
		s.bcast.Publish(ref, Frame{Kind: FrameProgress, Progress: out.Text, TaskID: out.TaskID})
		return nil
	}
	text := strings.TrimPrefix(out.Text, conductor.ProgressPrefix)
	if strings.TrimSpace(text) == "" {
		return nil
	}
	// Deliberately no noteSpoke: a thought is not an answer, so a turn that dies after only
	// thinking still leaves its plain-words failure behind.
	m := store.ChatMessage{
		ChatID: ref,
		Role:   store.RoleProgress,
		Text:   text,
		TS:     time.Now().UTC(),
		TaskID: out.TaskID,
	}
	if s.hold(ref, m) {
		return nil
	}
	msg, err := s.store.AppendChatMessage(ctx, m)
	if err != nil {
		return err
	}
	s.bcast.Publish(ref, Frame{Kind: FrameMessage, Message: msg})
	return nil
}

// PostActivity implements conductor.ActivityPoster: one tool call or thought, stored as its
// own row so a reload draws the same trail a watcher saw. Like progress it is not an
// answer, so it does not count as the turn having spoken.
func (s *Source) PostActivity(ctx context.Context, ref string, out conductor.Outbound) error {
	m := store.ChatMessage{
		ChatID: ref,
		Role:   store.RoleActivity,
		Text:   out.Text,
		TS:     time.Now().UTC(),
		TaskID: out.TaskID,
	}
	if s.hold(ref, m) {
		return nil
	}
	msg, err := s.store.AppendChatMessage(ctx, m)
	if err != nil {
		return err
	}
	s.bcast.Publish(ref, Frame{Kind: FrameMessage, Message: msg})
	return nil
}

// Attach implements conductor.Source.
//
// The bytes are deliberately not read. The browser is on the same origin as the control
// plane and fetches GET /artifacts/{id} with its own credential, so relaying megabytes
// through the conductor would buy nothing; what the chat needs is the artifact's identity.
// It lands on the newest assistant message — the turn loop posts a final before it resolves
// that final's attachments (step 17) — and the message frame is published again with the
// same seq, which a client keyed on seq replaces rather than appends.
func (s *Source) Attach(ctx context.Context, ref string, file conductor.Attachment) error {
	if file.ArtifactID == "" {
		return fmt.Errorf("attach %s to chat %s: no artifact id", file.Name, ref)
	}
	msg, err := s.store.AttachToLastAssistantMessage(ctx, ref, store.ChatAttachment{
		ArtifactID:  file.ArtifactID,
		Name:        file.Name,
		ContentType: file.ContentType,
		SizeBytes:   file.Size,
	})
	if err != nil {
		return err
	}
	s.bcast.Publish(ref, Frame{Kind: FrameMessage, Message: msg})
	return nil
}

// React implements conductor.Source: the turn's state, as an ephemeral frame. A reload
// re-derives it from the turn row, so nothing here needs to be stored — except a failure
// that never said anything, which would otherwise leave a chat looking like the question
// was ignored.
func (s *Source) React(ctx context.Context, ref string, kind conductor.Reaction) error {
	switch kind {
	case conductor.ReactionWorking:
		s.setAwaiting(ref, false)
		s.bcast.Publish(ref, Frame{Kind: FrameStatus, State: StatusStarted})
		return nil
	case conductor.ReactionAwaiting:
		s.setAwaiting(ref, true)
		s.bcast.Publish(ref, Frame{Kind: FrameStatus, State: StatusAwaiting})
		return nil
	case conductor.ReactionDone:
		s.setAwaiting(ref, false)
		s.release(ref)
		s.bcast.Publish(ref, Frame{Kind: FrameStatus, State: StatusFinished})
		return nil
	case conductor.ReactionFailed:
		s.setAwaiting(ref, false)
		spoke := s.tookSpoke(ref)
		s.release(ref)
		var err error
		if !spoke {
			err = s.storeSilentFailure(ctx, ref)
		}
		s.bcast.Publish(ref, Frame{Kind: FrameStatus, State: StatusFailed})
		return err
	case conductor.ReactionRefused, conductor.ReactionDeclined:
		// The web chat's caller is always a signed-in person, so nothing it sends is
		// refused for who sent it, and a declined playbook already says why in the chat.
		// Accepted and ignored rather than an error, so a change to the gate cannot turn
		// into a failure here.
		return nil
	default:
		return fmt.Errorf("chat: unknown reaction %q", kind)
	}
}

// storeSilentFailure leaves a row behind for a turn that failed without saying anything, so
// a reload shows why the question was never answered.
func (s *Source) storeSilentFailure(ctx context.Context, ref string) error {
	msg, err := s.store.AppendChatMessage(ctx, store.ChatMessage{
		ChatID: ref,
		Role:   store.RoleAssistant,
		Text:   "This turn could not be completed. An operator should check the conductor's log.",
		TS:     time.Now().UTC(),
	})
	if err != nil {
		return err
	}
	s.bcast.Publish(ref, Frame{Kind: FrameMessage, Message: msg})
	return nil
}

// appName is what this deployment is called now: its display name, or "Podium" when it was
// never renamed.
func (s *Source) appName(ctx context.Context) string {
	if s.brand != nil {
		if name := strings.TrimSpace(s.brand(ctx)); name != "" {
			return name
		}
	}
	return "Podium"
}

// mentionsBrand reports whether text names the deployment by its current display name, the
// mention the composer offers in place of "@Podium" once an admin has renamed it.
func (s *Source) mentionsBrand(ctx context.Context, text string) bool {
	if s.brand == nil {
		return false
	}
	return MentionsPodium(text, s.brand(ctx))
}
