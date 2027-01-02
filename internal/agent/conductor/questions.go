package conductor

// A question something asks in a conversation is in the inbox of the person it is asked of until
// it is answered (0051), whichever surface the conversation lives on. A Linear issue's
// conversation also records that it waits on a person (0048), for the Linear view's "waiting"
// state and its "needs attention" filter. The rest of what is kept about an issue — its title,
// team and state, and who touched it — the Linear source hands the store itself as the
// deliveries arrive.

import (
	"context"
	"time"

	"github.com/podium-ade/podium/internal/agent/store"
)

// conversationKey is the session key of the conversation ref is in: the mirrored conversation
// a source's ref names, or, for a message from the web, the conversation its chat records.
func (c *Conductor) conversationKey(ctx context.Context, src Source, ref string) string {
	if src == nil || c.store == nil {
		return ""
	}
	if key, ok := c.mirrorKey(src, ref); ok {
		return key
	}
	if src.Kind() != SourceChat || ref == "" {
		return ""
	}
	chat, err := c.store.GetChat(ctx, ref)
	if err != nil {
		return ""
	}
	return chat.SourceKey
}

// noteQuestion puts a question something asked in a conversation in the inbox of the person
// whose turn asked, and marks a Linear conversation as waiting on them. A failure is logged: the
// inbox and the view are conveniences, and the question is in the conversation.
func (c *Conductor) noteQuestion(ctx context.Context, src Source, ref string, out Outbound) {
	key := c.conversationKey(ctx, src, ref)
	if key == "" {
		return
	}
	chat, err := c.store.ChatBySourceKey(ctx, key)
	if err != nil {
		chat = store.Chat{}
	}
	asker := c.questionAsker(ctx, key, chat.ID, out.TaskID)
	if store.IsLinearConversation(key) {
		if err := c.store.SetLinearIssueAsked(ctx, key, true, asker); err != nil {
			c.logger.WarnContext(ctx, "recording that a Linear conversation waits on a person failed",
				"source_key", key, "error", err)
		}
	}
	if asker == "" || chat.ID == "" {
		return
	}
	if err := c.store.NotifyQuestion(ctx, asker, chat.ID, 0, "", out.Text); err != nil {
		c.logger.WarnContext(ctx, "putting a question in the inbox failed",
			"source_key", key, "login", asker, "error", err)
	}
}

// questionAsker is who a question in a conversation is asked of: the person whose turn
// asked it — who prompted it, or a routine's owner for its run — or "" for a turn that ran as
// nobody (a system routine's). The turn is the one that ran the task that asked, when the
// question came from a task, which is right even after the turn that delegated it has ended
// and another has started; otherwise it is the turn this conductor is running there.
func (c *Conductor) questionAsker(ctx context.Context, key, chatID, taskID string) string {
	if chatID != "" {
		if turns, err := c.store.ChatTurnRunners(ctx, chatID); err == nil {
			if t := store.NewTurnIndex(turns).TurnOf(taskID, time.Now().UTC()); t != nil {
				return t.Login
			}
		}
	}
	sess, err := c.store.GetSessionByKey(ctx, key)
	if err != nil {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if st := c.sessions[sess.ID]; st != nil && !isRoutineThread(st.turnThread) {
		return st.turnLogin
	}
	return ""
}

// clearQuestion is somebody saying something in a conversation: whatever it waited on has been
// answered, or the conversation has moved on.
func (c *Conductor) clearQuestion(ctx context.Context, _ Source, ev InboundEvent) {
	if ev.Routine != nil || c.store == nil {
		return
	}
	key := ev.SourceKey
	if store.IsLinearConversation(key) {
		if err := c.store.SetLinearIssueAsked(ctx, key, false, ""); err != nil {
			c.logger.WarnContext(ctx, "clearing a Linear conversation's question failed",
				"source_key", key, "error", err)
		}
	}
	// Answered — where the conversation lives, in the chat or from the inbox, which is the
	// chat: the item in the asked person's inbox goes with it.
	c.resolveQuestions(ctx, key)
}

// dropQuestion closes a conversation's question once the task that asked it has ended: stopped,
// or done waiting. Nothing is listening for the answer any more. Another task still waiting in
// the same conversation keeps the item, which is one per conversation. A Linear issue keeps its
// question: the issue itself still waits on the person, and a reply starts a turn there.
func (c *Conductor) dropQuestion(ctx context.Context, sessionID, sourceKey, taskID string) {
	if taskID == "" || c.store == nil {
		return
	}
	c.mu.Lock()
	st := c.sessions[sessionID]
	waiting := st != nil && ((st.awaitingTaskID != "" && st.awaitingTaskID != taskID) ||
		(st.watchdogTaskID != "" && st.watchdogTaskID != taskID))
	c.mu.Unlock()
	if waiting {
		return
	}
	if sourceKey == "" {
		sess, err := c.store.GetSession(ctx, sessionID)
		if err != nil {
			c.logger.WarnContext(ctx, "reading whose question to close failed", "session_id", sessionID, "error", err)
			return
		}
		sourceKey = sess.SourceKey
	}
	if store.IsLinearConversation(sourceKey) {
		return
	}
	c.resolveQuestions(ctx, sourceKey)
}

func (c *Conductor) resolveQuestions(ctx context.Context, sourceKey string) {
	if _, err := c.store.ResolveQuestions(ctx, sourceKey); err != nil {
		c.logger.WarnContext(ctx, "closing a conversation's question in the inbox failed",
			"source_key", sourceKey, "error", err)
	}
}
