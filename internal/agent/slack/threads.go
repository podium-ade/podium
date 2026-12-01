package slack

// Linked threads (docs/agent.md, "Slack threads in a message"). A person who writes "here's more
// on this: <link to a Slack thread>" to the assistant gets an answer shaped by what that thread
// said: the conductor briefs the turn with it, read once when the turn starts. The thread is only
// ever read. Nothing is posted in it, reacted on, or recorded as a conversation of Podium's.
//
// The bot reads every channel it is in, so what it can read is no guide to what a person may.
// A thread is briefed only when
//
//   - the person asking could read it in Slack: it is in a public channel and they are a full
//     member of this workspace, or they are a member of the channel it is in; and
//   - everybody who will read the answer could too, since the answer is read by all of them
//     and may quote it. In a Slack thread that is everybody in the channel the answer is posted
//     in, who must all be in the linked thread's channel unless it is that same channel or a
//     public one; and when the answer's channel is public, anybody in the workspace can read
//     it, so only a public thread, or that channel's own, is briefed there. In a web chat it is everybody the chat names (store.ChatReaders), each of whom
//     must have a Slack account that could read it; a chat open to every member or to anybody
//     with its link is only briefed with public channels. Anywhere else, a pull request or a
//     Linear issue, nothing is briefed.
//
// A link that fails any of this is left out and counted, never named, so the assistant knows
// there was something it was not given without learning what.

import (
	"context"
	"errors"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/slack-go/slack"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/store"
)

const (
	// maxThreadLinks is how many links one message is looked at for: the threads it briefs,
	// and a few that will be left out, past which the rest are simply not read.
	maxThreadLinks = 2*conductor.MaxBriefSlackThreads + 1
	// maxThreadPages is how many pages of replies one linked thread is read for. A thread
	// longer than this is briefed from its first pages, and marked trimmed.
	maxThreadPages = 3
	// maxMembers is the largest channel whose members are checked one by one. A larger one
	// is too many people to vouch for, and a private thread is not briefed into it.
	maxMembers = 1000
	// What a brief carries of one message and of all the linked threads together.
	maxThreadMessage = 1500
	maxThreadsBytes  = 16 * 1024
)

// threadLinkRE finds a Slack message link in a person's text: as typed, or inside the
// [label](url) a Slack link was turned into on the way in.
var threadLinkRE = regexp.MustCompile(`https://[A-Za-z0-9.-]+\.slack\.com/archives/[A-Z0-9]+/p[0-9]{16}[^\s<>|()\[\]"'` + "`" + `]*`)

var (
	threadPathRE = regexp.MustCompile(`^/archives/([CGD][A-Z0-9]+)/p([0-9]{10})([0-9]{6})/?$`)
	slackTSRE    = regexp.MustCompile(`^[0-9]{10}\.[0-9]{6}$`)
)

// threadLink is one link to a message in this workspace.
type threadLink struct {
	url     string
	channel string
	// ts is the linked message, and thread its thread's parent when the link said so (a
	// reply's link carries thread_ts); otherwise ts, until the read says otherwise.
	ts     string
	thread string
}

// ThreadsStore is what reading linked threads needs from the conductor's database: who reads
// a web chat.
type ThreadsStore = store.ChatAudience

// Threads briefs turns with the Slack threads their messages link: conductor.SlackThreadBriefer.
type Threads struct {
	// Current is the Slack source now, or nil when Slack is not connected: it changes when an
	// admin reconnects Slack, so it is asked each time.
	Current func() *Source
	Store   ThreadsStore
	Logger  *slog.Logger
}

// Brief is conductor.SlackThreadBriefer: the threads text links that login may read AND that
// everybody who will read the answer in the conversation conv (a source key) could read, in the brief's
// form, leaving out the thread conv is the conversation of. withheld counts the other
// links, whatever kept them out.
func (t *Threads) Brief(ctx context.Context, login, conv, text string) (out []conductor.BriefSlackThread, withheld int) {
	if t == nil || t.Current == nil {
		return nil, 0
	}
	s := t.Current()
	if s == nil {
		return nil, 0
	}
	links := s.threadLinks(text)
	if len(links) == 0 {
		return nil, 0
	}
	logger := t.Logger
	if logger == nil {
		logger = s.logger
	}
	b := &briefing{s: s, logger: logger, members: map[string]map[string]bool{}}
	b.speaker = s.userOf(ctx, login)
	b.audience = b.audienceOf(ctx, t.Store, login, conv)
	budget := maxThreadsBytes
	for _, l := range links {
		if conv == sourceKey(l.channel, l.thread) {
			continue
		}
		if len(out) == conductor.MaxBriefSlackThreads || budget <= 0 {
			withheld++
			continue
		}
		bt, here, ok := b.thread(ctx, l, conv, budget)
		switch {
		case here:
			continue
		case !ok:
			withheld++
			continue
		}
		budget -= threadSize(bt)
		out = append(out, bt)
	}
	return out, withheld
}

// threadLinks is the links to messages in this workspace that text holds, first first, each
// thread once.
func (s *Source) threadLinks(text string) []threadLink {
	if s.archiveBase == "" || !strings.Contains(text, "slack.com/archives/") {
		return nil
	}
	base, err := url.Parse(s.archiveBase)
	if err != nil || base.Host == "" {
		return nil
	}
	var out []threadLink
	for _, raw := range threadLinkRE.FindAllString(text, -1) {
		raw = strings.TrimRight(raw, ".,;:!?")
		u, err := url.Parse(raw)
		if err != nil || !strings.EqualFold(u.Host, base.Host) {
			continue
		}
		m := threadPathRE.FindStringSubmatch(u.Path)
		if m == nil {
			continue
		}
		l := threadLink{url: raw, channel: m[1], ts: m[2] + "." + m[3]}
		l.thread = l.ts
		if parent := u.Query().Get("thread_ts"); slackTSRE.MatchString(parent) {
			l.thread = parent
		}
		if slices.ContainsFunc(out, func(o threadLink) bool { return o.channel == l.channel && o.thread == l.thread }) {
			continue
		}
		out = append(out, l)
		if len(out) == maxThreadLinks {
			break
		}
	}
	return out
}

// briefing is one brief's worth of answers from Slack, so a channel's members are asked for
// once however many links name it.
type briefing struct {
	s        *Source
	logger   *slog.Logger
	speaker  string
	audience threadAudience
	members  map[string]map[string]bool
}

// threadAudience is who will read the answer, as far as briefing it with a thread goes.
type threadAudience struct {
	// none is a conversation whose readers cannot be told, or that is read outside Slack and
	// Podium: a pull request, a Linear issue. Nothing is briefed in it.
	none bool
	// channel is the Slack channel the answer is posted in.
	channel string
	// readers are a web chat's readers other than the speaker, as Slack users: "" for one
	// with no Slack account in this workspace.
	readers []string
	// publicOnly is a conversation whose readers cannot be named: a public Slack channel, which
	// anybody in the workspace can open, or a web chat open to every member or to anybody with
	// its link. Only a public channel's thread is briefed in it, besides, in a channel, that
	// channel's own.
	publicOnly bool
}

// audienceOf is who reads the answer in the conversation sourceKey, login asking.
func (b *briefing) audienceOf(ctx context.Context, st ThreadsStore, login, sourceKey string) threadAudience {
	none := threadAudience{none: true}
	if rest, ok := strings.CutPrefix(sourceKey, Kind+":"); ok {
		channel, _, ok := strings.Cut(rest, ":")
		if !ok || channel == "" {
			return none
		}
		// A public channel is read by anybody in the workspace, members or not, so its members
		// are no guide to who reads the answer: only a public thread may be quoted into it. So
		// is a channel whose privacy Slack would not say.
		switch b.s.channelPrivacy(ctx, channel) {
		case conductor.ChannelPrivate, conductor.ChannelIM, conductor.ChannelMPIM:
			return threadAudience{channel: channel}
		default:
			return threadAudience{channel: channel, publicOnly: true}
		}
	}
	chatID, ok := strings.CutPrefix(sourceKey, store.ChatSourceKeyPrefix)
	if !ok || chatID == "" || st == nil {
		return none
	}
	logins, err := store.ChatReaders(ctx, st, chatID)
	if err != nil {
		b.logger.DebugContext(ctx, "slack: listing a chat's readers failed", "chat_id", chatID, "error", err)
		return none
	}
	if logins == nil {
		return threadAudience{publicOnly: true}
	}
	var others []string
	for _, l := range logins {
		if l != login && !slices.Contains(others, l) {
			others = append(others, l)
		}
	}
	if len(others) > store.MaxBriefReaders {
		return threadAudience{publicOnly: true}
	}
	readers := make([]string, 0, len(others))
	for _, l := range others {
		readers = append(readers, b.s.userOf(ctx, l))
	}
	return threadAudience{readers: readers}
}

// thread reads one linked thread for the brief. here reports that it is the conversation the
// turn is in, which a link to a reply does not say until it is read; ok is false when it is
// not to be briefed, for any reason.
func (b *briefing) thread(ctx context.Context, l threadLink, conv string, budget int) (bt conductor.BriefSlackThread, here, ok bool) {
	if b.speaker == "" || b.audience.none {
		return bt, false, false
	}
	privacy := b.s.channelPrivacy(ctx, l.channel)
	if privacy == "" || !b.mayRead(ctx, l.channel, privacy) {
		return bt, false, false
	}
	msgs, more, err := b.s.readThread(ctx, l.channel, l.thread)
	if err != nil {
		b.logger.DebugContext(ctx, "slack: reading a linked thread failed", "channel", l.channel, "thread", l.thread, "error", err)
		return bt, false, false
	}
	if len(msgs) == 0 {
		return bt, false, false
	}
	parent := firstNonEmpty(msgs[0].ThreadTimestamp, msgs[0].Timestamp)
	if conv == sourceKey(l.channel, parent) {
		return bt, true, false
	}
	bt = conductor.BriefSlackThread{URL: l.url, Trimmed: more}
	if privacy != conductor.ChannelIM && privacy != conductor.ChannelMPIM {
		bt.Channel = b.s.channelName(ctx, l.channel)
	}
	bt.Messages, bt.Trimmed = b.s.threadMessages(ctx, msgs, budget, bt.Trimmed)
	if len(bt.Messages) == 0 {
		return bt, false, false
	}
	return bt, false, true
}

// mayRead reports whether the speaker and everybody in the audience could read channel.
func (b *briefing) mayRead(ctx context.Context, channel, privacy string) bool {
	public := privacy == conductor.ChannelPublic
	if !public && !b.isMember(ctx, channel, b.speaker) {
		return false
	}
	a := b.audience
	switch {
	case a.none:
		return false
	case a.channel != "":
		if a.channel == channel || public {
			return true
		}
		if a.publicOnly {
			return false
		}
		them, ok := b.membersOf(ctx, a.channel)
		if !ok {
			return false
		}
		for user := range them {
			if user != b.s.botUserID && !b.isMember(ctx, channel, user) {
				return false
			}
		}
		return true
	case a.publicOnly:
		return public
	}
	for _, user := range a.readers {
		if user == "" || (!public && !b.isMember(ctx, channel, user)) {
			return false
		}
	}
	return true
}

// isMember reports whether user is in channel, as far as this brief could tell.
func (b *briefing) isMember(ctx context.Context, channel, user string) bool {
	if user == "" {
		return false
	}
	them, ok := b.membersOf(ctx, channel)
	return ok && them[user]
}

// membersOf is channel's members, read once per brief. ok is false when Slack would not say,
// or when there are more than maxMembers of them.
func (b *briefing) membersOf(ctx context.Context, channel string) (map[string]bool, bool) {
	if them, seen := b.members[channel]; seen {
		return them, them != nil
	}
	them, err := b.s.readMembers(ctx, channel)
	if err != nil {
		b.logger.DebugContext(ctx, "slack: listing a channel's members failed", "channel", channel, "error", err)
	}
	b.members[channel] = them
	return them, them != nil
}

// errTooManyMembers is a channel larger than maxMembers.
var errTooManyMembers = errors.New("slack: too many members to check")

// readMembers is everybody in channel: conversations.members, paged.
func (s *Source) readMembers(ctx context.Context, channel string) (map[string]bool, error) {
	out := map[string]bool{}
	cursor := ""
	for {
		type page struct {
			users  []string
			cursor string
		}
		p, err := call(ctx, s.reads, func() (page, error) {
			users, next, err := s.api.GetUsersInConversationContext(ctx, &slack.GetUsersInConversationParameters{
				ChannelID: channel, Cursor: cursor, Limit: repliesPageLimit,
			})
			return page{users: users, cursor: next}, err
		})
		if err != nil {
			return nil, err
		}
		for _, u := range p.users {
			out[u] = true
		}
		if len(out) > maxMembers {
			return nil, errTooManyMembers
		}
		if p.cursor == "" {
			return out, nil
		}
		cursor = p.cursor
	}
}

// readThread is the thread whose parent, or one of whose messages, is ts: at most
// maxThreadPages pages of it, oldest first. more is true when there was more than that.
func (s *Source) readThread(ctx context.Context, channel, ts string) (msgs []slack.Message, more bool, err error) {
	cursor := ""
	for range maxThreadPages {
		params := &slack.GetConversationRepliesParameters{
			ChannelID: channel, Timestamp: ts, Cursor: cursor, Limit: repliesPageLimit, Inclusive: true,
		}
		page, hasMore, next, err := s.readPage(ctx, func() ([]slack.Message, bool, string, error) {
			return s.api.GetConversationRepliesContext(ctx, params)
		})
		if err != nil {
			return nil, false, err
		}
		msgs = append(msgs, page...)
		if !hasMore || next == "" {
			return msgs, false, nil
		}
		cursor = next
	}
	return msgs, true, nil
}

// threadMessages is a linked thread as the brief carries it: the message that started it and
// as many of the latest as fit in budget, oldest first, each at most maxThreadMessage bytes.
// The bot's own scaffolding is left out, as it is from a transcript.
func (s *Source) threadMessages(ctx context.Context, msgs []slack.Message, budget int, trimmed bool) ([]conductor.BriefSlackMessage, bool) {
	var all []conductor.BriefSlackMessage
	for i := range msgs {
		e, ok := s.entry(ctx, msgs[i])
		if !ok {
			continue
		}
		text, cut := clipText(fromMrkdwn(e.Text), maxThreadMessage)
		trimmed = trimmed || cut
		all = append(all, conductor.BriefSlackMessage{Author: oneLineText(e.Author, 100), At: e.TS, Text: text})
	}
	if len(all) == 0 {
		return nil, trimmed
	}
	first := all[0]
	left := budget - messageSize(first)
	var latest []conductor.BriefSlackMessage
	for i := len(all) - 1; i >= 1; i-- {
		size := messageSize(all[i])
		if size > left {
			trimmed = true
			break
		}
		left -= size
		latest = append(latest, all[i])
	}
	slices.Reverse(latest)
	return append([]conductor.BriefSlackMessage{first}, latest...), trimmed
}

// userOf is the Slack user login is in this workspace: found by their email, and only when
// Slack proves that email theirs and them a full member (verifiedEmail). "" is nobody, and
// is remembered for accountTTL like a found user.
func (s *Source) userOf(ctx context.Context, login string) string {
	login = podiumLogin(login)
	if login == "" {
		return ""
	}
	s.mu.Lock()
	hit, ok := s.byLogin[login]
	s.mu.Unlock()
	if ok && time.Since(hit.at) < accountTTL {
		return hit.user
	}
	user := ""
	info, err := s.readUser(ctx, func() (*slack.User, error) { return s.api.GetUserByEmailContext(ctx, login) })
	if err != nil {
		s.logger.DebugContext(ctx, "slack: finding a person by email failed", "error", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil && info != nil && info.ID != "" {
		if acct := s.rememberAccountLocked(info.ID, info); acct.login == login {
			user = info.ID
		}
	}
	if err == nil || isNotFound(err) {
		if s.byLogin == nil {
			s.byLogin = map[string]loginUser{}
		}
		s.byLogin[login] = loginUser{user: user, at: time.Now()}
	}
	return user
}

// loginUser is one userOf answer, remembered.
type loginUser struct {
	user string
	at   time.Time
}

// isNotFound is Slack saying there is no such user, which is an answer rather than a failure.
func isNotFound(err error) bool {
	return err != nil && strings.Contains(err.Error(), "users_not_found")
}

// threadSize is roughly what a thread adds to a brief, in bytes of JSON.
func threadSize(bt conductor.BriefSlackThread) int {
	n := 60 + len(bt.URL) + len(bt.Channel)
	for _, m := range bt.Messages {
		n += messageSize(m)
	}
	return n
}

func messageSize(m conductor.BriefSlackMessage) int {
	return len(m.Author) + len(m.At) + len(m.Text) + 40
}

// clipText cuts text to at most limit bytes on a rune boundary, and says whether it did.
func clipText(text string, limit int) (string, bool) {
	text = strings.TrimSpace(text)
	if len(text) <= limit {
		return text, false
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return strings.TrimSpace(text[:cut]) + "…", true
}

// oneLineText is text on one line, at most limit bytes.
func oneLineText(text string, limit int) string {
	flat, _ := clipText(strings.Join(strings.Fields(text), " "), limit)
	return flat
}
