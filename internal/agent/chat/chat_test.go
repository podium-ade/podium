package chat

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/profiles"
	"github.com/podium-ade/podium/internal/agent/store"
)

// fakeStore is the two chat tables in memory. It keeps the one behaviour the SQL is relied
// on for — a per-chat monotonic seq — and nothing else.
type fakeStore struct {
	mu            sync.Mutex
	chats         map[string]store.Chat
	messages      map[string][]store.ChatMessage
	personalities map[string]store.Personality
	running       map[string]bool
	// pulls is chat_pull_requests, keyed the way its primary key is, with pullOrder
	// keeping the insertion order the query reads them back in.
	pulls     map[string]*fakePull
	pullOrder []string
	// failAppend makes the next AppendChatMessage fail, to prove the turn slot is given
	// back when the write does not land.
	failAppend bool
	// participants is chat_participants: who may write a chat besides its owner.
	participants map[string][]string
	// viewers is who a chat was shared with as a viewer (phase 5): they may read, not write.
	viewers map[string][]string
	// queued is turn_queue, by chat, as the conductor would have written it.
	queued map[string][]store.QueuedTurn
}

// fakePull is one row of chat_pull_requests, tombstone and all.
type fakePull struct {
	pr       store.ChatPullRequest
	detached bool
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		chats:    map[string]store.Chat{},
		messages: map[string][]store.ChatMessage{},
		running:  map[string]bool{},

		participants: map[string][]string{},
		queued:       map[string][]store.QueuedTurn{},
	}
}

func (f *fakeStore) RecordChatMessage(ctx context.Context, msg store.ChatMessage) (store.ChatMessage, bool, error) {
	row, err := f.AppendChatMessage(ctx, msg)
	return row, err == nil, err
}

// ChatRole is chat_role for the fake: the owner, an editor for every participant, and a
// viewer for whoever viewers names (phase 5).
func (f *fakeStore) ChatRole(_ context.Context, chatID, viewer string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.chats[chatID]
	if !ok {
		return "", fmt.Errorf("%w: chat %s", store.ErrNotFound, chatID)
	}
	if c.Login == viewer {
		return store.RoleOwner, nil
	}
	for _, p := range f.participants[chatID] {
		if p == viewer {
			return store.RoleEditor, nil
		}
	}
	for _, v := range f.viewers[chatID] {
		if v == viewer {
			return store.RoleViewer, nil
		}
	}
	return "", nil
}

func (f *fakeStore) AddChatParticipant(_ context.Context, chatID, login, _ string, _ time.Time) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.participants[chatID] {
		if p == login {
			return false, nil
		}
	}
	f.participants[chatID] = append(f.participants[chatID], login)
	return true, nil
}

func (f *fakeStore) MarkChatMultiplayer(_ context.Context, chatID string) (store.Chat, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.chats[chatID]
	if !ok || c.Multiplayer || len(f.participants[chatID]) < 2 {
		return store.Chat{}, false, nil
	}
	c.Multiplayer = true
	f.chats[chatID] = c
	return c, true, nil
}

func (f *fakeStore) ListQueuedTurnsForChat(_ context.Context, chatID string) ([]store.QueuedTurn, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]store.QueuedTurn(nil), f.queued[chatID]...), nil
}

func (f *fakeStore) add(id, login string) store.Chat {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := store.Chat{ID: id, Title: store.DefaultChatTitle, Login: login, CreatedAt: time.Now().UTC(), AutoTitle: true}
	f.chats[id] = c
	return c
}

func (f *fakeStore) GetChat(_ context.Context, id string) (store.Chat, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.chats[id]
	if !ok {
		return store.Chat{}, fmt.Errorf("%w: chat %s", store.ErrNotFound, id)
	}
	return c, nil
}

func (f *fakeStore) GetPersonality(_ context.Context, id string) (store.Personality, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p, ok := f.personalities[id]
	if !ok {
		return store.Personality{}, fmt.Errorf("%w: personality %s", store.ErrNotFound, id)
	}
	return p, nil
}

func (f *fakeStore) AppendChatMessage(_ context.Context, msg store.ChatMessage) (store.ChatMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failAppend {
		return store.ChatMessage{}, errors.New("fake store: the append failed")
	}
	msg.Seq = uint64(len(f.messages[msg.ChatID])) + 1
	if msg.TS.IsZero() {
		msg.TS = time.Now().UTC()
	}
	f.messages[msg.ChatID] = append(f.messages[msg.ChatID], msg)
	return msg, nil
}

func (f *fakeStore) ListChatMessages(_ context.Context, chatID string, fromSeq uint64) ([]store.ChatMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.ChatMessage
	for _, m := range f.messages[chatID] {
		if m.Seq > fromSeq {
			out = append(out, m)
		}
	}
	return out, nil
}

func (f *fakeStore) GetChatMessage(_ context.Context, chatID string, seq uint64) (store.ChatMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.messages[chatID] {
		if m.Seq == seq {
			return m, nil
		}
	}
	return store.ChatMessage{}, store.ErrNotFound
}

func (f *fakeStore) AttachToLastAssistantMessage(
	_ context.Context, chatID string, file store.ChatAttachment,
) (store.ChatMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := len(f.messages[chatID]) - 1; i >= 0; i-- {
		if f.messages[chatID][i].Role != store.RoleAssistant {
			continue
		}
		f.messages[chatID][i].Attachments = append(f.messages[chatID][i].Attachments, file)
		return f.messages[chatID][i], nil
	}
	return store.ChatMessage{}, fmt.Errorf("%w: chat %s has no message to attach to", store.ErrNotFound, chatID)
}

func (f *fakeStore) ChatTurnRunning(_ context.Context, chatID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.running[chatID], nil
}

func (f *fakeStore) SetChatChoice(
	_ context.Context, id string, c store.ChatChoice,
) (store.Chat, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	chat, ok := f.chats[id]
	if !ok {
		return store.Chat{}, fmt.Errorf("%w: chat %s", store.ErrNotFound, id)
	}
	// Whatever it is given, empty included: switching back to the default is a choice.
	chat.ChatChoice = c
	f.chats[id] = chat
	return chat, nil
}

func (f *fakeStore) SetChatTitle(_ context.Context, id, title string) (store.Chat, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.chats[id]
	if !ok {
		return store.Chat{}, fmt.Errorf("%w: chat %s", store.ErrNotFound, id)
	}
	if c.AutoTitle {
		c.Title = title
		f.chats[id] = c
	}
	return c, nil
}

// The pull-request half of the fake keeps the two behaviours the SQL is relied on for: one
// row per (chat, url), and a detach that tombstones rather than deletes.
func (f *fakeStore) key(chatID, url string) string { return chatID + "\x00" + url }

func (f *fakeStore) LinkChatPullRequest(_ context.Context, pr store.ChatPullRequest) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pulls == nil {
		f.pulls = map[string]*fakePull{}
	}
	if _, ok := f.pulls[f.key(pr.ChatID, pr.URL)]; ok {
		return false, nil
	}
	pr.Source = store.PullRequestFromTurn
	pr.CreatedAt = time.Now().UTC()
	f.pulls[f.key(pr.ChatID, pr.URL)] = &fakePull{pr: pr}
	f.pullOrder = append(f.pullOrder, f.key(pr.ChatID, pr.URL))
	return true, nil
}

func (f *fakeStore) AttachChatPullRequest(
	_ context.Context, pr store.ChatPullRequest,
) (store.ChatPullRequest, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pulls == nil {
		f.pulls = map[string]*fakePull{}
	}
	pr.Source = store.PullRequestFromHuman
	if have, ok := f.pulls[f.key(pr.ChatID, pr.URL)]; ok {
		have.detached = false
		have.pr.Source = store.PullRequestFromHuman
		return have.pr, nil
	}
	pr.CreatedAt = time.Now().UTC()
	f.pulls[f.key(pr.ChatID, pr.URL)] = &fakePull{pr: pr}
	f.pullOrder = append(f.pullOrder, f.key(pr.ChatID, pr.URL))
	return pr, nil
}

func (f *fakeStore) DetachChatPullRequest(_ context.Context, chatID, url string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	have, ok := f.pulls[f.key(chatID, url)]
	if !ok || have.detached {
		return fmt.Errorf("%w: chat %s has no link to %s", store.ErrNotFound, chatID, url)
	}
	have.detached = true
	return nil
}

func (f *fakeStore) ListChatPullRequests(_ context.Context, chatID string) ([]store.ChatPullRequest, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []store.ChatPullRequest{}
	for _, k := range f.pullOrder {
		have := f.pulls[k]
		if have.detached || have.pr.ChatID != chatID {
			continue
		}
		out = append(out, have.pr)
	}
	return out, nil
}

func newSource(t *testing.T, st Store) *Source {
	t.Helper()
	src, err := New(Options{PlacedWait: -1, Store: st, DisplayName: "Podium", UIURL: "https://podium.example/"})
	require.NoError(t, err)
	return src
}

// drain reads one event, or fails rather than hanging.
func drainEvent(t *testing.T, src *Source) conductor.InboundEvent {
	t.Helper()
	select {
	case ev := <-src.Events():
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("no inbound event arrived")
		return conductor.InboundEvent{}
	}
}

func TestSendStoresTheMessageAndStartsATurn(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()

	msg, err := src.Send(context.Background(), SendRequest{
		ChatID: "chat_1", Login: "alice", Text: "how many active accounts last month",
	})
	require.NoError(t, err)
	assert.Equal(t, uint64(1), msg.Seq)
	assert.Equal(t, store.RoleUser, msg.Role)

	// The human's own message is broadcast before the turn starts, so the bubble appears
	// as soon as it is sent rather than when the answer arrives.
	frame := recv(t, sub)
	assert.Equal(t, FrameMessage, frame.Kind)
	assert.Equal(t, "how many active accounts last month", frame.Message.Text)

	ev := drainEvent(t, src)
	assert.Equal(t, conductor.SourceChat, ev.SourceKind)
	assert.Equal(t, conductor.SourceChat, ev.BriefKind, "the runtime's schema knows chat")
	assert.Equal(t, "chat:chat_1", ev.SourceKey)
	assert.Equal(t, "chat_1", ev.Ref)
	assert.Equal(t, "alice", ev.Author)
	assert.Empty(t, ev.Playbook,
		"a chat names no playbook: the assistant answers it and delegates the work")
	assert.Equal(t, "https://podium.example/agent/chat/chat_1", ev.URL,
		"the deep link becomes a memory's provenance chip")
	assert.Empty(t, ev.Env, "only the dev source asks for task environment")
	assert.Empty(t, ev.PersonalityName, "a Podium chat names no personal assistant")
	assert.Empty(t, ev.PersonalityPrompt, "a Podium chat appends nothing to the prompt")
	assert.True(t, ev.Override.Empty(), "a Podium chat with no composer choice follows the profile")
}

func TestSendAppendsAPersonalityAndRefusesADeletedOne(t *testing.T) {
	st := newFakeStore()
	st.personalities = map[string]store.Personality{
		"pers_owl": {
			ID: "pers_owl", Login: "alice", Name: "night-owl", Instructions: "Speak briefly.",
			Agent: "grok", Model: "grok-4.6", Effort: "low",
		},
		"pers_plain": {ID: "pers_plain", Login: "alice", Name: "plain", Instructions: "Be plain."},
	}
	chat := st.add("chat_owl", "alice")
	chat.PersonalityID = "pers_owl"
	st.chats["chat_owl"] = chat
	src := newSource(t, st)
	ctx := context.Background()

	// An empty composer choice uses the voice's model, and the chat does not store it,
	// so a later edit of the voice still applies to this thread.
	_, err := src.Send(ctx, SendRequest{ChatID: "chat_owl", Login: "alice", Text: "hello"})
	require.NoError(t, err)
	ev := drainEvent(t, src)
	assert.Equal(t, "night-owl", ev.PersonalityName)
	assert.Equal(t, "Speak briefly.", ev.PersonalityPrompt)
	assert.Equal(t, profiles.Override{Agent: "grok", Model: "grok-4.6", Effort: "low"}, ev.Override)
	stored, err := st.GetChat(ctx, "chat_owl")
	require.NoError(t, err)
	assert.Equal(t, store.ChatChoice{}, stored.ChatChoice)

	require.NoError(t, src.React(ctx, "chat_owl", conductor.ReactionDone))
	_, err = src.Send(ctx, SendRequest{
		ChatID: "chat_owl", Login: "alice", Text: "use this one",
		Override: profiles.Override{Agent: "claude", Model: "claude-opus-5", Effort: "high"},
	})
	require.NoError(t, err)
	ev = drainEvent(t, src)
	assert.Equal(t, profiles.Override{Agent: "claude", Model: "claude-opus-5", Effort: "high"}, ev.Override)
	stored, err = st.GetChat(ctx, "chat_owl")
	require.NoError(t, err)
	assert.Equal(t, store.ChatChoice{Agent: "claude", Model: "claude-opus-5", Effort: "high"}, stored.ChatChoice)

	plain := st.add("chat_plain", "alice")
	plain.PersonalityID = "pers_plain"
	st.chats["chat_plain"] = plain
	_, err = src.Send(ctx, SendRequest{ChatID: "chat_plain", Login: "alice", Text: "hello"})
	require.NoError(t, err)
	ev = drainEvent(t, src)
	assert.True(t, ev.Override.Empty(), "a voice with no model of its own follows Podium")

	gone := st.add("chat_gone", "alice")
	gone.PersonalityID = "pers_missing"
	st.chats["chat_gone"] = gone
	_, err = src.Send(context.Background(), SendRequest{ChatID: "chat_gone", Login: "alice", Text: "hello"})
	require.ErrorIs(t, err, ErrPersonalityGone)
	msgs, err := st.ListChatMessages(context.Background(), "chat_gone", 0)
	require.NoError(t, err)
	assert.Empty(t, msgs, "a deleted assistant stores no message")

	st.personalities["pers_bob"] = store.Personality{ID: "pers_bob", Login: "bob", Name: "bob", Instructions: "nope"}
	stolen := st.add("chat_stolen", "alice")
	stolen.PersonalityID = "pers_bob"
	st.chats["chat_stolen"] = stolen
	_, err = src.Send(context.Background(), SendRequest{ChatID: "chat_stolen", Login: "alice", Text: "hello"})
	require.ErrorIs(t, err, ErrPersonalityGone)
}

func TestSeqIsMonotonicPerChat(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	st.add("chat_2", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	for i := range 3 {
		msg, err := src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "one"})
		require.NoError(t, err)
		assert.Equal(t, uint64(i+1), msg.Seq)
		drainEvent(t, src)
		require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionDone))
	}
	// A second chat has its own seq space.
	msg, err := src.Send(ctx, SendRequest{ChatID: "chat_2", Login: "alice", Text: "one"})
	require.NoError(t, err)
	assert.Equal(t, uint64(1), msg.Seq)
}

func TestAnotherLoginsChatIsNotThere(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)

	_, err := src.Send(context.Background(), SendRequest{ChatID: "chat_1", Login: "bob", Text: "hello"})
	require.Error(t, err)
	assert.ErrorIs(t, err, store.ErrNotFound,
		"the existence of another login's chat is not bob's business")
	// And nothing was written.
	msgs, err := st.ListChatMessages(context.Background(), "chat_1", 0)
	require.NoError(t, err)
	assert.Empty(t, msgs)
}

func TestASecondMessageWhileATurnRunsIsQueuedBehindIt(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	first, err := src.SendMessage(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "first"})
	require.NoError(t, err)
	assert.True(t, first.Addressed)
	assert.Zero(t, first.Ahead, "nothing was running, so it starts now")

	// The turn row does not exist yet — the conductor has not even read the event — and a
	// second send is accepted and reported as waiting behind the first, never refused.
	require.False(t, st.running["chat_1"])
	second, err := src.SendMessage(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "second"})
	require.NoError(t, err)
	assert.Equal(t, 1, second.Ahead, "one turn ahead: the one in flight")

	// The second waits out of the record: written now, it would be read in the middle of the
	// answer to the first. The conductor records it as its turn starts (RecordHeld).
	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 1, "only the first is in the record")
	assert.Equal(t, "first", msgs[0].Text)
	require.Len(t, src.Events(), 2, "and both are turns the conductor queues in order")
	<-src.Events()
	ev := <-src.Events()
	assert.True(t, ev.Held)
	assert.Zero(t, ev.ChatSeq)
	assert.Equal(t, "second", ev.Text)

	// Its turn starts: now it is in the record, after everything said before it.
	require.NoError(t, src.RecordHeld(ctx, &ev))
	assert.False(t, ev.Held)
	assert.Equal(t, uint64(2), ev.ChatSeq)
	msgs, err = st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Equal(t, "second", msgs[1].Text)
	assert.True(t, msgs[1].Addressed)
	assert.Equal(t, "alice", msgs[1].AuthorLogin)
}

func TestTalkBetweenPeopleIsNeverHeld(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	c := st.chats["chat_1"]
	c.Multiplayer = true
	st.chats["chat_1"] = c
	src := newSource(t, st)
	ctx := context.Background()

	_, err := src.SendMessage(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "@Podium first"})
	require.NoError(t, err)
	res, err := src.SendMessage(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "bob, look"})
	require.NoError(t, err)
	assert.False(t, res.Addressed)
	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 2, "said to people while Podium works, it is in the record at once")
	assert.Equal(t, "bob, look", msgs[1].Text)
}

func TestAReplyWhileAwaitingIsAccepted(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	_, err := src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "first"})
	require.NoError(t, err)
	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionAwaiting))

	_, err = src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "the answer"})
	require.NoError(t, err)

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Equal(t, "the answer", msgs[1].Text)
}

func TestATurnLeftRunningByADeadProcessCountsAsAhead(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	st.running["chat_1"] = true
	// A fresh process: nothing in memory, and the turns table is the only witness.
	src := newSource(t, st)

	res, err := src.SendMessage(context.Background(), SendRequest{ChatID: "chat_1", Login: "alice", Text: "hello"})
	require.NoError(t, err)
	assert.Equal(t, 1, res.Ahead)
}

func TestAFailedWriteGivesTheTurnSlotBack(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	st.failAppend = true

	_, err := src.Send(context.Background(), SendRequest{ChatID: "chat_1", Login: "alice", Text: "hello"})
	require.Error(t, err)

	st.failAppend = false
	_, err = src.Send(context.Background(), SendRequest{ChatID: "chat_1", Login: "alice", Text: "hello"})
	assert.NoError(t, err, "a chat must not be wedged by a write that failed")
}

func TestConcurrentSendsAreEachATurn(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)

	const senders = 8
	var wg sync.WaitGroup
	for i := range senders {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := src.Send(context.Background(), SendRequest{
				ChatID: "chat_1", Login: "alice", Text: fmt.Sprintf("message %d", i),
			})
			assert.NoError(t, err)
		}(i)
	}
	wg.Wait()
	// Each is a turn for the conductor; it is the queue there, not a refusal here, that makes
	// them one at a time (conductor/queue.go).
	assert.Len(t, src.Events(), senders)
}

func TestProgressIsStoredAsTheTaskTalking(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()
	ctx := context.Background()

	id, err := src.Post(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutProgress, Text: conductor.ProgressPrefix + "reading the schema",
	})
	require.NoError(t, err)
	require.NotEmpty(t, id, "the turn loop edits whatever Post returned")
	// An edit appends: a chat has no placeholder to replace.
	require.NoError(t, src.Edit(ctx, "chat_1", id, conductor.Outbound{
		Type: conductor.OutProgress, Text: conductor.ProgressPrefix + "running the query",
	}))

	first := recv(t, sub)
	require.Equal(t, FrameMessage, first.Kind)
	assert.Equal(t, store.RoleProgress, first.Message.Role)
	assert.Equal(t, "reading the schema", first.Message.Text, "the prefix is Slack's, not the chat's")
	assert.Equal(t, "running the query", recv(t, sub).Message.Text)

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 2, "a reload shows the trail, because the task said it")
	assert.Equal(t, uint64(1), msgs[0].Seq)
	assert.Equal(t, uint64(2), msgs[1].Seq)
}

func TestActivityIsStoredWithTheTaskItCameFrom(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()
	ctx := context.Background()

	doc := `{"kind":"tool","id":"c1","tool":"bash","status":"completed"}`
	require.NoError(t, src.PostActivity(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutActivity, TaskID: "task_1", Text: doc,
	}))

	f := recv(t, sub)
	require.Equal(t, FrameMessage, f.Kind)
	assert.Equal(t, store.RoleActivity, f.Message.Role)
	assert.Equal(t, doc, f.Message.Text)
	assert.Equal(t, "task_1", f.Message.TaskID)
	assert.False(t, src.tookSpoke("chat_1"), "a tool call is not an answer")
}

func TestThePlaceholderIsNotAMessage(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()
	ctx := context.Background()

	_, err := src.Post(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutProgress, Text: conductor.Placeholder, TaskID: "task_01",
	})
	require.NoError(t, err)

	frame := recv(t, sub)
	require.Equal(t, FrameProgress, frame.Kind, "the running indicator's line, not the transcript's")
	assert.Equal(t, conductor.Placeholder, frame.Progress)
	assert.Equal(t, "task_01", frame.TaskID)

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	assert.Empty(t, msgs, "nobody said it")
}

func TestAFinalIsStoredAndBroadcast(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()
	ctx := context.Background()

	_, err := src.Post(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutFinal, Text: "4,812 active accounts in August.", TaskID: "task_01",
	})
	require.NoError(t, err)

	frame := recv(t, sub)
	require.Equal(t, FrameMessage, frame.Kind)
	assert.Equal(t, store.RoleAssistant, frame.Message.Role)
	assert.Equal(t, "4,812 active accounts in August.", frame.Message.Text)

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 1)
	assert.Equal(t, "4,812 active accounts in August.", msgs[0].Text)
}

func TestAnAttachmentLandsOnTheFinalAndKeepsItsSeq(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()
	ctx := context.Background()

	_, err := src.Post(ctx, "chat_1", conductor.Outbound{Type: conductor.OutFinal, Text: "See report.csv."})
	require.NoError(t, err)
	final := recv(t, sub)

	require.NoError(t, src.Attach(ctx, "chat_1", conductor.Attachment{
		Name: "report.csv", ContentType: "text/csv", Size: 1024,
		ArtifactID: "art_01", TaskID: "task_01",
	}))
	updated := recv(t, sub)
	require.Equal(t, FrameMessage, updated.Kind)
	assert.Equal(t, final.Message.Seq, updated.Message.Seq,
		"the same message, republished: a client keyed on seq replaces rather than appends")
	require.Len(t, updated.Message.Attachments, 1)
	assert.Equal(t, "art_01", updated.Message.Attachments[0].ArtifactID)
	assert.Equal(t, "report.csv", updated.Message.Attachments[0].Name)
}

func TestAnAttachmentWithNoArtifactIDIsRefused(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	_, err := src.Post(context.Background(), "chat_1", conductor.Outbound{
		Type: conductor.OutFinal, Text: "See report.csv.",
	})
	require.NoError(t, err)

	// The browser downloads GET /artifacts/{id}. A name alone is not a thing it can fetch.
	err = src.Attach(context.Background(), "chat_1", conductor.Attachment{Name: "report.csv"})
	assert.ErrorContains(t, err, "no artifact id")
}

func TestAFailurePostIsStoredSoItSurvivesAReload(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	_, err := src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "hello"})
	require.NoError(t, err)
	drainEvent(t, src)
	_, err = src.Post(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutFailure, Text: "Something went wrong on my side. Task `task_01`.",
	})
	require.NoError(t, err)
	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionFailed))

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 2, "the human's question and the conductor's own words, and nothing invented")
	assert.Equal(t, "Something went wrong on my side. Task `task_01`.", msgs[1].Text)
}

func TestAFailureThatSaidNothingStillLeavesSomethingBehind(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	_, err := src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "hello"})
	require.NoError(t, err)
	drainEvent(t, src)
	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionWorking))
	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionFailed))

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 2)
	assert.Contains(t, msgs[1].Text, "could not be completed",
		"a reload must not look like the question was ignored")
}

func TestReactionsBecomeStatusFrames(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()
	ctx := context.Background()

	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionWorking))
	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionDone))
	assert.Equal(t, StatusStarted, recv(t, sub).State)
	assert.Equal(t, StatusFinished, recv(t, sub).State)

	assert.ErrorContains(t, src.React(ctx, "chat_1", conductor.Reaction("shrug")), "unknown reaction")
}

func TestTheTranscriptIsTheWholeConversation(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	_, err := src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "first question"})
	require.NoError(t, err)
	drainEvent(t, src)
	_, err = src.Post(ctx, "chat_1", conductor.Outbound{Type: conductor.OutFinal, Text: "first answer"})
	require.NoError(t, err)
	// Progress is stored, and still not in the history: a turn's own half-finished thoughts
	// are not what the next one needs to read.
	_, err = src.Post(ctx, "chat_1", conductor.Outbound{Type: conductor.OutProgress, Text: "thinking"})
	require.NoError(t, err)
	require.NoError(t, src.PostActivity(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutActivity, Text: `{"kind":"reasoning","text":"hm"}`,
	}))

	entries, err := src.FetchTranscript(ctx, "chat_1")
	require.NoError(t, err)
	require.Len(t, entries, 2)
	assert.Equal(t, conductor.RoleUser, entries[0].Role)
	assert.Equal(t, "alice", entries[0].Author)
	assert.Equal(t, "first question", entries[0].Text)
	assert.Equal(t, conductor.RoleAssistant, entries[1].Role)
	assert.Equal(t, "Podium", entries[1].Author, "the bot's own entries carry its display name")
	assert.Equal(t, "first answer", entries[1].Text)
	assert.NotEmpty(t, entries[0].TS)
}

func TestTheTranscriptOfAChatThatIsNotThere(t *testing.T) {
	src := newSource(t, newFakeStore())
	_, err := src.FetchTranscript(context.Background(), "chat_nope")
	assert.ErrorIs(t, err, store.ErrNotFound)
}

func TestTheFirstMessageNamesTheChat(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	sub := src.Subscribe(context.Background(), "chat_1")
	defer sub.Close()

	_, err := src.Send(context.Background(), SendRequest{
		ChatID: "chat_1", Login: "alice", Text: "how many active accounts last month",
	})
	require.NoError(t, err)
	drainEvent(t, src)
	_ = recv(t, sub) // the user message
	meta := recv(t, sub)
	assert.Equal(t, FrameChat, meta.Kind)
	assert.Equal(t, "how many active accounts last month", meta.Chat.Title)

	got, err := st.GetChat(context.Background(), "chat_1")
	require.NoError(t, err)
	assert.Equal(t, "how many active accounts last month", got.Title)

	require.NoError(t, src.React(context.Background(), "chat_1", conductor.ReactionDone))
	_, err = src.Send(context.Background(), SendRequest{
		ChatID: "chat_1", Login: "alice", Text: "something else",
	})
	require.NoError(t, err)
	got, err = st.GetChat(context.Background(), "chat_1")
	require.NoError(t, err)
	assert.Equal(t, "how many active accounts last month", got.Title, "the title is not rewritten on later messages")
}

func TestASuppliedTitleIsNotOverwritten(t *testing.T) {
	st := newFakeStore()
	st.mu.Lock()
	st.chats["chat_1"] = store.Chat{
		ID: "chat_1", Title: "August numbers", Login: "alice", CreatedAt: time.Now().UTC(),
	}
	st.mu.Unlock()
	src := newSource(t, st)

	_, err := src.Send(context.Background(), SendRequest{
		ChatID: "chat_1", Login: "alice", Text: "how many active accounts",
	})
	require.NoError(t, err)
	got, err := st.GetChat(context.Background(), "chat_1")
	require.NoError(t, err)
	assert.Equal(t, "August numbers", got.Title)
}

func TestSetAutoTitleReplacesAQueryTitle(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	_, err := src.Send(context.Background(), SendRequest{
		ChatID: "chat_1", Login: "alice", Text: "how many active accounts last month",
	})
	require.NoError(t, err)

	require.NoError(t, src.SetAutoTitle(context.Background(), "chat_1", "August account totals"))
	got, err := st.GetChat(context.Background(), "chat_1")
	require.NoError(t, err)
	assert.Equal(t, "August account totals", got.Title)
}

func TestAPullRequestsChatKeepsItsPullRequestsName(t *testing.T) {
	st := newFakeStore()
	st.add("chat_pr", "")
	c := st.chats["chat_pr"]
	c.SourceKey, c.Origin, c.Title = "github:acme/api#42", store.OriginGitHub, "#42: Fix login"
	st.chats["chat_pr"] = c
	src := newSource(t, st)

	require.NoError(t, src.SetAutoTitle(context.Background(), "chat_pr", "CI failure triage"))
	got, err := st.GetChat(context.Background(), "chat_pr")
	require.NoError(t, err)
	assert.Equal(t, "#42: Fix login", got.Title, "the pull request names its conversation, not a turn in it")
}

func TestAnEmptyMessageIsRefused(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	_, err := src.Send(context.Background(), SendRequest{ChatID: "chat_1", Login: "alice", Text: "   \n "})
	assert.ErrorContains(t, err, "some text")
	_, err = src.Send(context.Background(), SendRequest{Login: "alice", Text: "hello"})
	assert.ErrorContains(t, err, "chat id is required")
}

func TestWithNoUIURLThereIsNoDeepLink(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src, err := New(Options{PlacedWait: -1, Store: st, DisplayName: "Podium"})
	require.NoError(t, err)
	assert.Empty(t, src.URL("chat_1"), "a link to nowhere is worse than none")
}

func TestASourceNeedsAStore(t *testing.T) {
	_, err := New(Options{PlacedWait: -1})
	assert.ErrorContains(t, err, "a store is required")
}

// TestEveryRowRecordsWhoSaidIt. A conversation carries three kinds of line — the assistant
// thinking on this host, the conductor announcing a delegation, and a delegated task's own
// words — and they are all stored under the same two roles. The task id is the only thing
// that tells them apart, and dropping it here is what made the UI credit the assistant's own
// thinking to a container it had not started yet.
func TestEveryRowRecordsWhoSaidIt(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	// The assistant, in the conductor's own process: no task.
	require.NoError(t, src.Edit(ctx, "chat_1", "", conductor.Outbound{
		Type: conductor.OutProgress, Text: conductor.ProgressPrefix + "delegating this",
	}))
	// The conductor announcing a delegation, and then the task talking.
	require.NoError(t, src.Edit(ctx, "chat_1", "", conductor.Outbound{
		Type: conductor.OutProgress, Text: "Working on this in a `podium` task", TaskID: "task_01",
	}))
	_, err := src.Post(ctx, "chat_1", conductor.Outbound{
		Type: conductor.OutFinal, Text: "done", TaskID: "task_01",
	})
	require.NoError(t, err)

	msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
	require.NoError(t, err)
	require.Len(t, msgs, 3)
	assert.Empty(t, msgs[0].TaskID, "the assistant's own words are not a task's")
	assert.Equal(t, "task_01", msgs[1].TaskID)
	assert.Equal(t, "task_01", msgs[2].TaskID, "an answer relayed from a task says which one")
}

// TestAChatRemembersWhatItIsAnsweredOn. The point is that a person picks a model once. It is
// the OVERRIDE that is stored, so a conversation that asked for nothing keeps following
// profile.yaml — and switching back to the default is itself a choice, expressed by sending
// nothing and recorded by clearing the row.
func TestAChatRemembersWhatItIsAnsweredOn(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src := newSource(t, st)
	ctx := context.Background()

	_, err := src.Send(ctx, SendRequest{
		ChatID: "chat_1", Login: "alice", Text: "on grok please",
		Override: profiles.Override{Agent: "grok", Model: "grok-4.6", Effort: "high"},
	})
	require.NoError(t, err)
	drainEvent(t, src)

	got, err := st.GetChat(ctx, "chat_1")
	require.NoError(t, err)
	assert.Equal(t, store.ChatChoice{Agent: "grok", Model: "grok-4.6", Effort: "high"}, got.ChatChoice)

	// Back to the assistant's own, which is a decision and not an absence of one.
	require.NoError(t, src.React(ctx, "chat_1", conductor.ReactionDone))
	_, err = src.Send(ctx, SendRequest{ChatID: "chat_1", Login: "alice", Text: "default is fine"})
	require.NoError(t, err)
	drainEvent(t, src)

	got, err = st.GetChat(ctx, "chat_1")
	require.NoError(t, err)
	assert.Equal(t, store.ChatChoice{}, got.ChatChoice, "clearing the override is remembered too")
}

// A delivery that changed (landed after a retry, failed for good, put back in the queue) is
// sent to a watcher as the message again, under its own seq, read fresh so it carries the
// deliveries the store attaches. Nobody watching and no relay is nothing to do.
func TestADeliveryChangeResendsTheMessage(t *testing.T) {
	st := newFakeStore()
	src := newSource(t, st)
	ctx := context.Background()
	msg, err := st.AppendChatMessage(ctx, store.ChatMessage{ChatID: "chat_1", Role: store.RoleAssistant, Text: "the answer"})
	require.NoError(t, err)

	src.DeliveryChanged("chat_1", msg.Seq) // nobody watches: a no-op, and no panic

	sub := src.Subscribe(ctx, "chat_1")
	defer sub.Close()
	src.DeliveryChanged("chat_1", msg.Seq)
	select {
	case f := <-sub.Frames():
		assert.Equal(t, FrameMessage, f.Kind)
		assert.Equal(t, msg.Seq, f.Message.Seq)
		assert.Equal(t, "the answer", f.Message.Text)
	case <-time.After(2 * time.Second):
		t.Fatal("the changed message was not resent")
	}
	src.DeliveryChanged("chat_1", 999) // a message that is not there is logged, not sent
	select {
	case f := <-sub.Frames():
		t.Fatalf("a missing message was sent: %+v", f)
	case <-time.After(50 * time.Millisecond):
	}
}

// A send answers with where the conductor put the message, when the conductor says in time,
// and with its own estimate when it does not.
func TestSendAnswersWithWhereTheConductorPutIt(t *testing.T) {
	st := newFakeStore()
	st.add("chat_1", "alice")
	src, err := New(Options{PlacedWait: 2 * time.Second, Store: st, DisplayName: "Podium"})
	require.NoError(t, err)

	go func() {
		ev := <-src.Events()
		require.NotNil(t, ev.Placed, "a web message asks where it went")
		ev.Placed(3)
	}()
	res, err := src.SendMessage(context.Background(), SendRequest{ChatID: "chat_1", Login: "alice", Text: "hi"})
	require.NoError(t, err)
	assert.Equal(t, 3, res.Ahead)

	quiet, err := New(Options{PlacedWait: 20 * time.Millisecond, Store: st, DisplayName: "Podium"})
	require.NoError(t, err)
	start := time.Now()
	res, err = quiet.SendMessage(context.Background(), SendRequest{ChatID: "chat_1", Login: "alice", Text: "again"})
	require.NoError(t, err)
	assert.Zero(t, res.Ahead, "the estimate: nothing running, nothing queued")
	assert.Less(t, time.Since(start), time.Second)
	drainEvent(t, quiet)
}

// The notice that a chat is now multiplayer names the deployment as it is called now.
func TestTheMultiplayerNoticeUsesTheDisplayName(t *testing.T) {
	ctx := context.Background()
	for brand, want := range map[string]string{
		"Acme AI": "Bob is in this chat too now — Acme AI only answers when mentioned.",
		"":        "Bob is in this chat too now — Podium only answers when mentioned.",
	} {
		st := newFakeStore()
		st.chats["chat_1"] = store.Chat{ID: "chat_1"}
		st.participants["chat_1"] = []string{"alice@acme.com", "bob@acme.com"}
		src, err := New(Options{PlacedWait: -1, Store: st, DisplayName: "Podium",
			Brand: func(context.Context) string { return brand }})
		require.NoError(t, err)
		src.Multiplayer(ctx, "chat_1", "Bob")
		msgs, err := st.ListChatMessages(ctx, "chat_1", 0)
		require.NoError(t, err)
		require.Len(t, msgs, 1)
		assert.Equal(t, want, msgs[0].Text)
	}
}
