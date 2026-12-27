// Package slack holds the bot's Slack identity: a Socket Mode connection, mentions turned
// into inbound events, and the four ways the conductor talks back. It implements
// conductor.Source and knows nothing about sessions, tasks or briefs.
package slack

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/slack-go/slack"
	"github.com/slack-go/slack/slackevents"
	"github.com/slack-go/slack/socketmode"
	"golang.org/x/time/rate"

	"github.com/podium-ade/podium/internal/agent/conductor"
	"github.com/podium-ade/podium/internal/agent/ghreview"
)

// Kind is the source kind Slack sessions are recorded under.
const Kind = "slack"

// MaxMessageChars is Slack's own per-message limit. Longer text is split at the last
// newline before the limit and posted as consecutive messages.
const MaxMessageChars = 4000

// MaxSectionChars is the most text one section block holds. An answer with a byline is
// posted as blocks, so its last part has to fit in one.
const MaxSectionChars = 3000

// repliesPageLimit is how many thread replies one conversations.replies call asks for.
// Slack caps it at 200 and recommends less.
const repliesPageLimit = 200

// dedupeTTL is how long a (channel, ts) pair is remembered. Slack delivers a mention in a
// channel as both an app_mention and a message event, so one message must not start two
// turns; a few minutes is far longer than the gap between the two deliveries.
const dedupeTTL = 5 * time.Minute

// writeRate is the ceiling on calls that CHANGE the conversation: posting, editing,
// reacting and uploading. chat.postMessage is Slack's special-tier method at roughly one
// per second per channel, and it is the one this bot leans on hardest, so the write path
// stays at one per second.
const writeRate = 1

// readRate is the ceiling on calls that only READ: conversations.replies and users.info.
// Slack's tiers put both far above the write path — an internal app reads a thread at 50+
// requests a minute — and one limiter across everything made a turn's transcript fetch and
// its author lookups queue behind the placeholder for a second each. Well under the tier,
// because the point is to stop reads waiting on writes, not to run at the ceiling.
const readRate = 10

// The reaction names a turn's states show as, where the workspace has no agent sessions. A
// session is Slack's own "working" beside the thread, with its Stop, and the steps message and
// the answer say the rest, so a workspace that has them gets no reactions at all. One without
// them has nothing else that says a message was heard before the first step, so there the
// states are reactions: ⏳ while it runs, ✅ when it worked, ❌ when it did not.
const (
	emojiWorking = "hourglass_flowing_sand"
	emojiDone    = "white_check_mark"
	emojiFailed  = "x"
	// emojiRefused is "I will not act on this": the speaker is not in Podium. It is what they
	// see only when the note saying so privately could not be sent (refusedText).
	emojiRefused = "no_entry_sign"
)

// refusedText is what somebody who is not in Podium is told, privately, when they mention the
// bot. It is Linear's refusal (linear.refusedText), with Slack's name in it and the app's own
// name for Podium: app is what the bot is called in this workspace, the name they just
// mentioned.
// signIn, when set, is where they sign in, said at the end.
func refusedText(app, signIn string) string {
	text := "I can only help people who use " + app + ". Sign in to " + app +
		" with the email you use in Slack, then ask me again."
	if signIn != "" {
		text += " " + signIn
	}
	return text
}

// appName is the bot's display name in this workspace, or the deployment's when Slack will
// not say (brandName).
func (s *Source) appName(ctx context.Context) string {
	if s.botUserID == "" {
		return s.brandName(ctx)
	}
	if name := s.displayName(ctx, s.botUserID); name != "" && name != s.botUserID {
		return name
	}
	return s.brandName(ctx)
}

// brandName is what this deployment is called now: its display name, or "Podium" when it was
// never renamed.
func (s *Source) brandName(ctx context.Context) string {
	if s.brand != nil {
		if name := strings.TrimSpace(s.brand(ctx)); name != "" {
			return name
		}
	}
	return "Podium"
}

// Options configures the source.
type Options struct {
	// AppToken is the xapp-… app-level token with connections:write. SENSITIVE.
	AppToken string
	// BotToken is the xoxb-… bot token. SENSITIVE.
	BotToken string
	Logger   *slog.Logger
	// TeamIDs are workspaces (T…) and Enterprise Grid orgs (E…) whose full members may also be
	// matched to a Podium login, beside the bot's own workspace from auth.test:
	// PODIUM_SLACK_TEAM_IDS, for a company whose people are in several workspaces the bot is
	// not installed in. A Slack Connect stranger, a guest and everything else verifiedEmail
	// refuses is still refused whatever team they are in.
	TeamIDs []string
	// Brand is what this deployment is called right now, empty when it was never renamed.
	// Optional: it is the name the refusal falls back to when Slack will not say what the bot
	// is called, and "Podium" without it.
	Brand func(ctx context.Context) string
	// SignInURL is the web UI's address, said at the end of the refusal so a stranger knows
	// where to sign in. Empty, when no public address is configured, leaves it out: a dev
	// install's own address would be a link nobody in Slack can open.
	SignInURL string

	// apiURL points the Web API at somewhere other than Slack. It is unexported because
	// the only caller that has any business setting it is this package's own test: every
	// method below that talks to Slack was, until it existed, covered by nothing at all.
	// Must end in a slash — the library concatenates the method name onto it.
	apiURL string
}

// Source is the Slack integration.
type Source struct {
	api    *slack.Client
	sm     *socketmode.Client
	logger *slog.Logger
	brand  func(context.Context) string
	// signIn is Options.SignInURL.
	signIn string
	events chan conductor.InboundEvent
	// writes and reads are separate because Slack's limits are per method and the two
	// paths are an order of magnitude apart. See writeRate and readRate.
	writes *rate.Limiter
	reads  *rate.Limiter

	// botUserID and botID identify the bot's own messages, so they are never relayed back
	// to it as input and are marked as the assistant in a transcript.
	botUserID string
	botID     string
	// botTeamID and botEnterpriseID are the workspace (and Enterprise Grid org) the bot is
	// installed in. A speaker is only ever matched to a Podium login when they are a full
	// member of THIS workspace: see verifiedEmail.
	botTeamID       string
	botEnterpriseID string
	// teams is Options.TeamIDs.
	teams     []string
	mentionRE *regexp.Regexp
	// archiveBase is the workspace's https://team.slack.com, used to build permalinks
	// without an extra API call per turn.
	archiveBase string

	mu    sync.Mutex
	users map[string]string
	// accounts is what users.info proved about each speaker, refreshed every
	// accountTTL: the workspace email they may be matched to Podium by (empty when they
	// failed any check), their picture, and the identities key. See account.
	accounts map[string]slackAccount
	// ids is users inverted, name to ID, so a reply that says @name can tag them. A name two
	// people share maps to "" and is left as text.
	ids      map[string]string
	channels map[string]string
	// privacy is each channel's conductor.Channel* privacy, resolved with its name.
	privacy map[string]string
	// byLogin is the Slack user each Podium login was found to be (threads.go, userOf).
	byLogin map[string]loginUser
	seen    map[string]time.Time

	// steps is each running turn's thinking-steps message, by ref (steps.go), and
	// stepsEvery the least time between two edits of one: stepsInterval, except in a test.
	stepsMu    sync.Mutex
	steps      map[string]*turnSteps
	stepsEvery time.Duration
	// statusOff is set once Slack refuses the "is thinking…" status (a token without
	// assistant:write, say), so a turn does not ask again for an answer already known.
	statusOff atomic.Bool
	// thinkingIn is every thread showing the status, by channel/thread, until the bot posts
	// there (which clears it on Slack's side) or the turn ends.
	thinkingIn map[string]bool

	// review is the GitHub App source, nil when GitHub is not configured. A mention that
	// names a pull-request URL (or that lands in a thread already bound to one) is
	// forwarded there so Slack and GitHub share one session per PR.
	review ReviewDoor

	// botToken and apiBase are for the one Web API method slack-go does not have,
	// agents.sessions.setStatus (session.go).
	botToken string
	apiBase  string
	// sessions is each thread's agent session as this source last set it, by
	// channel/thread, guarded by stepsMu. sessionsOff is set once Slack refuses sessions
	// (an app not declared as an agent); the "is thinking…" status is used instead.
	sessions map[string]threadSession
	// handovers is the work under each ref that a turn handed to a delegated task
	// (handover.go), guarded by stepsMu.
	handovers map[string]*handover
	// reacting is every ref whose turn shows its state as reactions because no session showed
	// it, and since when, guarded by stepsMu: its outcome takes the ⏳ off (outcomeShown).
	reacting    map[string]time.Time
	sessionsOff atomic.Bool
	// sessionsOn is set once Slack has accepted a session in this process: the workspace does
	// them. Before that, and before any refusal, which it is is not known.
	sessionsOn atomic.Bool
	// stopWarned is set once the missing-subscription warning has been logged.
	stopWarned atomic.Bool
	// stop is what a Stop in Slack calls (SetStopper).
	stop Stopper
}

// ReviewDoor is the GitHub source as Slack is allowed to see it: bind a thread to a PR
// review, and ingest a mention as if it had been an @ on that PR.
type ReviewDoor interface {
	LookupSlack(ctx context.Context, slackRef string) (sourceKey string, ok bool, err error)
	BindSlack(ctx context.Context, slackRef, sourceKey string) error
	IngestSlack(ctx context.Context, m ghreview.SlackMention) error
}

var _ conductor.Source = (*Source)(nil)

// New builds the source. Nothing is dialled until Run.
func New(opts Options) (*Source, error) {
	if opts.AppToken == "" || opts.BotToken == "" {
		return nil, errors.New("slack: both the app-level token and the bot token are required")
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	// OptionAppLevelToken lives in the main slack package, not socketmode.
	options := []slack.Option{slack.OptionAppLevelToken(opts.AppToken)}
	if opts.apiURL != "" {
		options = append(options, slack.OptionAPIURL(opts.apiURL))
	}
	api := slack.New(opts.BotToken, options...)
	apiBase := slack.APIURL
	if opts.apiURL != "" {
		apiBase = opts.apiURL
	}
	return &Source{
		brand:    opts.Brand,
		signIn:   strings.TrimSpace(opts.SignInURL),
		botToken: opts.BotToken,
		apiBase:  apiBase,
		api:      api,
		sm:       socketmode.New(api),
		logger:   logger,
		events:   make(chan conductor.InboundEvent, 32),
		writes:   rate.NewLimiter(writeRate, 1),
		reads:    rate.NewLimiter(readRate, 1),
		users:    map[string]string{},
		ids:      map[string]string{},
		channels: map[string]string{},
		privacy:  map[string]string{},
		seen:     map[string]time.Time{},
		teams:    opts.TeamIDs,

		stepsEvery: stepsInterval,
	}, nil
}

// Check tries a pair against Slack without holding anything open: auth.test for the bot
// token and apps.connections.open for the app-level one, which are the two calls Run would
// fail on. Settings uses it to refuse a mistyped token before it is saved.
func Check(ctx context.Context, appToken, botToken string) error {
	if _, err := slack.New(botToken).AuthTestContext(ctx); err != nil {
		return fmt.Errorf("slack did not accept the bot token: %w", err)
	}
	if _, _, err := slack.New("", slack.OptionAppLevelToken(appToken)).StartSocketModeContext(ctx); err != nil {
		return fmt.Errorf("slack did not accept the app-level token: %w", err)
	}
	return nil
}

// SetReview attaches the GitHub App source. Called from agent.New before Run; nil is
// "GitHub is not configured" and leaves mention handling unchanged.
func (s *Source) SetReview(r ReviewDoor) { s.review = r }

// Kind implements conductor.Source.
func (s *Source) Kind() string { return Kind }

// Events implements conductor.Source. The channel closes when Run returns.
func (s *Source) Events() <-chan conductor.InboundEvent { return s.events }

// Run learns the bot's own identity and then holds the Socket Mode connection until ctx is
// cancelled. Reconnects are the library's; this only logs and counts them.
func (s *Source) Run(ctx context.Context) error {
	defer close(s.events)

	auth, err := s.api.AuthTestContext(ctx)
	if err != nil {
		return fmt.Errorf("slack: auth.test failed (is the bot token right?): %w", err)
	}
	s.botUserID = auth.UserID
	s.botID = auth.BotID
	s.mu.Lock()
	s.botTeamID = auth.TeamID
	s.botEnterpriseID = auth.EnterpriseID
	s.mu.Unlock()
	s.mentionRE = regexp.MustCompile(`<@` + regexp.QuoteMeta(auth.UserID) + `(\|[^>]*)?>`)
	s.archiveBase = strings.TrimSuffix(auth.URL, "/")
	s.logger.InfoContext(ctx, "slack source connected",
		"team", auth.Team, "bot_user_id", auth.UserID, "bot_id", auth.BotID)

	done := make(chan error, 1)
	go func() { done <- s.sm.RunContext(ctx) }()

	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-done:
			if err != nil && ctx.Err() == nil {
				return fmt.Errorf("slack: socket mode ended: %w", err)
			}
			return nil
		case evt := <-s.sm.Events:
			s.handle(ctx, evt)
		}
	}
}

// handle dispatches one Socket Mode event. Every Events API request is acked before any
// work starts: the library requires an ack within three seconds, and an ack never carries
// content — Slack rejects a response of 20 KiB or more and the error surfaces here.
func (s *Source) handle(ctx context.Context, evt socketmode.Event) {
	switch evt.Type {
	case socketmode.EventTypeEventsAPI:
		if evt.Request != nil {
			if err := s.sm.Ack(*evt.Request); err != nil {
				s.logger.WarnContext(ctx, "acking a slack event failed", "error", err)
			}
		}
		api, ok := evt.Data.(slackevents.EventsAPIEvent)
		if !ok {
			return
		}
		s.inner(ctx, api)
	case socketmode.EventTypeConnected:
		s.logger.InfoContext(ctx, "slack socket mode connected")
	case socketmode.EventTypeDisconnect:
		s.logger.WarnContext(ctx, "slack socket mode disconnected; the library will reconnect")
	case socketmode.EventTypeInvalidAuth:
		s.logger.ErrorContext(ctx, "slack rejected the app-level token; no events will arrive")
	case socketmode.EventTypeConnectionError, socketmode.EventTypeIncomingError:
		s.logger.WarnContext(ctx, "slack socket mode error", "event", string(evt.Type), "data", fmt.Sprint(evt.Data))
	default:
	}
}

// inner turns an app_mention or a message into an inbound event. The concrete inner types
// are POINTERS: slackevents builds them with reflect.New, so a value-typed case compiles
// and never matches.
func (s *Source) inner(ctx context.Context, api slackevents.EventsAPIEvent) {
	switch ev := api.InnerEvent.Data.(type) {
	case *slackevents.AppMentionEvent:
		if ev.BotID != "" || ev.User == s.botUserID {
			return
		}
		s.emit(ctx, ev.Channel, ev.TimeStamp, ev.ThreadTimeStamp, ev.User, ev.Text)
	case *slackevents.MessageEvent:
		s.message(ctx, ev)
	case *AgentSessionStoppedEvent:
		// Off the event loop: stopping a turn that is just starting waits for it to become
		// stoppable, for seconds.
		go s.sessionStopped(ctx, ev)
	default:
	}
}

// message handles a message event. Three kinds of it matter:
//
//   - a DM to the bot, which is always input;
//   - an edit or a delete (message_changed, message_deleted), which updates what Podium
//     recorded and never starts anything;
//   - a reply in a thread, which is recorded as conversation (RecordOnly) and never starts
//     anything either. The conductor drops it unless Podium already holds that thread, so a
//     channel's chatter is never stored for a thread Podium is not part of.
//
// A message that mentions the bot also arrives as app_mention, and that is the copy that
// starts a turn. It is skipped here: recorded first as chatter, it would be found already
// recorded when the mention arrived, and the mention would be dropped as a duplicate.
// Anything from a bot — this one included — is never input.
func (s *Source) message(ctx context.Context, ev *slackevents.MessageEvent) {
	switch ev.SubType {
	case "message_changed":
		s.changed(ctx, ev)
		return
	case "message_deleted":
		s.deleted(ctx, ev)
		return
	case "", "thread_broadcast", "file_share":
		// Somebody talking. A broadcast reply and a message with a file are still that.
	default:
		// A join, a topic change, a pin: not conversation.
		return
	}
	if ev.BotID != "" || ev.User == "" || ev.User == s.botUserID {
		return
	}
	if ev.ChannelType == "im" {
		s.emit(ctx, ev.Channel, ev.TimeStamp, ev.ThreadTimeStamp, ev.User, ev.Text)
		return
	}
	if ev.ThreadTimeStamp == "" || ev.ThreadTimeStamp == ev.TimeStamp || s.mentionsBot(ev.Text) {
		return
	}
	s.record(ctx, ev.Channel, ev.TimeStamp, ev.ThreadTimeStamp, ev.User, ev.Text)
}

// mentionsBot reports whether text @mentions this bot.
func (s *Source) mentionsBot(text string) bool {
	return s.mentionRE != nil && s.mentionRE.MatchString(text)
}

// record offers a thread reply nobody put to Podium as conversation. It is not deduplicated
// here: the conductor's record is, by the message's ts.
func (s *Source) record(ctx context.Context, channel, ts, threadTS, user, text string) {
	if channel == "" || ts == "" {
		return
	}
	ev := s.said(ctx, channel, ts, threadTS, user, text)
	ev.RecordOnly = true
	ev.Mentioned = false
	ev.MirrorKey = s.boundReview(ctx, channel, threadOf(threadTS, ts))
	// A pull request's conversation is everybody's, so a thread bound to one never takes a reply
	// to be for the bot.
	ev.AnswerIfAlone = ev.MirrorKey == ""
	s.offer(ctx, ev)
}

// boundReview is the pull-request conversation a thread is bound to, or "" when it is not
// bound to one. A thread that asked for a review is a door into the PR's conversation, so
// what is said in it afterwards — the replies nobody put to Podium, edits, deletes — is
// recorded in the PR's chat, where its mentions already are.
func (s *Source) boundReview(ctx context.Context, channel, thread string) string {
	if s.review == nil || channel == "" || thread == "" {
		return ""
	}
	key, ok, err := s.review.LookupSlack(ctx, channel+"/"+thread)
	if err != nil {
		s.logger.WarnContext(ctx, "slack: looking up a thread's review bind failed", "error", err)
		return ""
	}
	if !ok {
		return ""
	}
	return key
}

// changed is an edit. Slack also sends message_changed when nothing a person typed moved —
// a link unfurled, a reply count went up — and those are not edits.
func (s *Source) changed(ctx context.Context, ev *slackevents.MessageEvent) {
	msg := ev.Message
	if msg == nil || msg.BotID != "" || msg.User == "" || msg.User == s.botUserID {
		return
	}
	if ev.PreviousMessage != nil && ev.PreviousMessage.Text == msg.Text {
		return
	}
	out := s.said(ctx, ev.Channel, msg.Timestamp, msg.ThreadTimestamp, msg.User, msg.Text)
	out.Change = conductor.ChangeEdited
	out.TS = parseTS(firstNonEmpty(ev.EventTimeStamp, ev.TimeStamp))
	out.MirrorKey = s.boundReview(ctx, ev.Channel, threadOf(msg.ThreadTimestamp, msg.Timestamp))
	s.offer(ctx, out)
}

// deleted is a message removed from Slack. Podium keeps what it recorded and marks it.
func (s *Source) deleted(ctx context.Context, ev *slackevents.MessageEvent) {
	ts := ev.DeletedTimeStamp
	prev := ev.PreviousMessage
	if ts == "" && prev != nil {
		ts = prev.Timestamp
	}
	if ts == "" {
		return
	}
	threadTS := ""
	if prev != nil {
		threadTS = prev.ThreadTimestamp
	}
	thread := threadOf(threadTS, ts)
	s.offer(ctx, conductor.InboundEvent{
		SourceKind: Kind,
		SourceKey:  sourceKey(ev.Channel, thread),
		Ref:        Ref(ev.Channel, thread, ts),
		Channel:    ev.Channel,
		ExternalID: ts,
		Change:     conductor.ChangeDeleted,
		MirrorKey:  s.boundReview(ctx, ev.Channel, thread),
		TS:         parseTS(firstNonEmpty(ev.EventTimeStamp, ev.TimeStamp)),
		BriefKind:  conductor.SourceSlack,
	})
}

// said is one person's message as an inbound event, before anything decides what it is.
func (s *Source) said(ctx context.Context, channel, ts, threadTS, user, text string) conductor.InboundEvent {
	thread := threadOf(threadTS, ts)
	acct := s.account(ctx, user)
	return conductor.InboundEvent{
		SourceKind:     Kind,
		SourceKey:      sourceKey(channel, thread),
		Ref:            Ref(channel, thread, ts),
		Channel:        channel,
		ChannelName:    s.channelName(ctx, channel),
		ChannelPrivacy: s.channelPrivacy(ctx, channel),
		ThreadURL:      s.permalink(channel, thread),
		Author:         s.displayName(ctx, user),
		// A candidate: the conductor keeps it only for a login that has signed in.
		Login:           acct.login,
		SpeakerProvider: conductor.SpeakerSlack,
		SpeakerID:       acct.externalID,
		SpeakerAvatar:   acct.avatar,
		ExternalID:      ts,
		ExternalURL:     s.permalink(channel, ts),
		Text:            s.inbound(ctx, text),
		TS:              parseTS(ts),
		URL:             s.permalink(channel, ts),
		BriefKind:       conductor.SourceSlack,
	}
}

// inbound is what a person typed, as Podium keeps it: the bot's mention gone, other people's
// mentions turned into their names, and Slack's mrkdwn turned into Markdown, which is what
// every other surface and the web chat store (decision 19).
func (s *Source) inbound(ctx context.Context, text string) string {
	return fromMrkdwn(s.resolveMentions(ctx, s.stripMention(text)))
}

func (s *Source) offer(ctx context.Context, ev conductor.InboundEvent) {
	select {
	case s.events <- ev:
	case <-ctx.Done():
	}
}

// History is what the thread said before ref's message, oldest first, as conversation: every
// human message, none of the bot's, and never the message ref names. The conductor reads it
// once, when a mention in a thread that already had replies opens Podium's record of it, so
// the record starts where the thread did.
func (s *Source) History(ctx context.Context, ref string) ([]conductor.InboundEvent, error) {
	channel, thread, trigger, err := ParseRef(ref)
	if err != nil {
		return nil, err
	}
	if thread == trigger {
		// The mention started the thread: there is nothing before it.
		return nil, nil
	}
	var out []conductor.InboundEvent
	cursor := ""
	for {
		params := &slack.GetConversationRepliesParameters{
			ChannelID: channel,
			Timestamp: thread,
			Cursor:    cursor,
			Limit:     repliesPageLimit,
			Inclusive: true,
		}
		msgs, hasMore, next, err := s.readPage(ctx, func() ([]slack.Message, bool, string, error) {
			return s.api.GetConversationRepliesContext(ctx, params)
		})
		if err != nil {
			return nil, fmt.Errorf("slack: read thread %s/%s: %w", channel, thread, err)
		}
		for i := range msgs {
			m := msgs[i]
			if !beforeTS(m.Timestamp, trigger) {
				return out, nil
			}
			if m.BotID != "" || m.User == "" || m.User == s.botUserID {
				continue
			}
			switch m.SubType {
			case "", "thread_broadcast", "file_share":
			default:
				continue
			}
			ev := s.said(ctx, channel, m.Timestamp, thread, m.User, m.Text)
			ev.RecordOnly = true
			out = append(out, ev)
		}
		if !hasMore || next == "" {
			return out, nil
		}
		cursor = next
	}
}

// beforeTS reports whether Slack timestamp a is earlier than b. Slack timestamps are
// "seconds.micros" with a fixed six-digit fraction, so comparing them as times is exact.
func beforeTS(a, b string) bool {
	return parseTS(a).Before(parseTS(b))
}

// emit normalises one message and offers it to the conductor. A mention in a channel
// arrives twice — as app_mention and as message — so (channel, ts) is deduplicated here.
func (s *Source) emit(ctx context.Context, channel, ts, threadTS, user, text string) {
	if channel == "" || ts == "" {
		return
	}
	if !s.firstSighting(channel, ts) {
		return
	}
	thread := threadOf(threadTS, ts)
	ev := s.said(ctx, channel, ts, threadTS, user, text)
	acct := s.account(ctx, user)
	if s.forwardReview(ctx, channel, thread, ts, ev.Author, ev.Text, acct) {
		return
	}
	// Everything that reaches emit is an @mention or a DM: addressed to the bot.
	ev.Mentioned = true
	s.offer(ctx, ev)
}

// forwardReview reports whether this mention is a pull-request review and has been handed
// to the GitHub source. A thread is one PR: two URLs, or a second PR in an already-bound
// thread, are refused here rather than becoming a Slack conversation of their own.
func (s *Source) forwardReview(ctx context.Context, channel, thread, ts, author, text string, acct slackAccount) bool {
	if s.review == nil {
		return false
	}
	slackRef := channel + "/" + thread
	bound, ok, err := s.review.LookupSlack(ctx, slackRef)
	if err != nil {
		s.logger.WarnContext(ctx, "github: looking up a slack review bind failed", "error", err)
		return false
	}
	prs := conductor.FindPullRequests(text)

	if ok {
		owner, repo, number, parsed := ghreview.ParseSourceKey(bound)
		if !parsed {
			return false
		}
		if len(prs) == 1 && (prs[0].Owner != owner || prs[0].Repo != repo || prs[0].Number != number) {
			_, _ = s.Post(ctx, Ref(channel, thread, ts), conductor.Outbound{
				Type: conductor.OutFailure,
				Text: fmt.Sprintf("This thread is reviewing %s/%s#%d. Start a new thread to review a different pull request.", owner, repo, number),
			})
			return true
		}
		if err := s.review.IngestSlack(ctx, ghreview.SlackMention{
			PR: conductor.PullRequest{
				URL: ghreview.PRURL(owner, repo, number), Owner: owner, Repo: repo, Number: number,
			},
			Channel: channel, Thread: thread, Trigger: ts,
			Author: author, Text: text, TS: parseTS(ts),
			Permalink: s.permalink(channel, ts),
			Login:     acct.login, SpeakerID: acct.externalID, SpeakerAvatar: acct.avatar,
		}); err != nil {
			s.logger.WarnContext(ctx, "github: ingesting a slack mention failed", "error", err)
		}
		return true
	}

	if len(prs) == 0 {
		return false
	}
	if len(prs) > 1 {
		names := make([]string, 0, len(prs))
		for _, pr := range prs {
			names = append(names, fmt.Sprintf("%s/%s#%d", pr.Owner, pr.Repo, pr.Number))
		}
		_, _ = s.Post(ctx, Ref(channel, thread, ts), conductor.Outbound{
			Type: conductor.OutFailure,
			Text: "A review thread is one pull request. Name exactly one of: " + strings.Join(names, ", ") + ".",
		})
		return true
	}

	pr := prs[0]
	key := ghreview.SourceKeyPR(pr)
	if err := s.review.BindSlack(ctx, slackRef, key); err != nil {
		if errors.Is(err, ghreview.ErrBoundToOther) {
			_, _ = s.Post(ctx, Ref(channel, thread, ts), conductor.Outbound{
				Type: conductor.OutFailure,
				Text: "This thread is already reviewing a different pull request. Start a new thread.",
			})
			return true
		}
		s.logger.WarnContext(ctx, "github: binding a slack thread to a pull request failed", "error", err)
		return false
	}
	if err := s.review.IngestSlack(ctx, ghreview.SlackMention{
		PR:      pr,
		Channel: channel, Thread: thread, Trigger: ts,
		Author: author, Text: text, TS: parseTS(ts),
		Permalink: s.permalink(channel, ts),
		Login:     acct.login, SpeakerID: acct.externalID, SpeakerAvatar: acct.avatar,
	}); err != nil {
		s.logger.WarnContext(ctx, "github: ingesting a slack mention failed", "error", err)
	}
	return true
}

// firstSighting reports whether (channel, ts) has not been seen, and records it. The map is
// pruned on the way in, so it cannot grow without bound.
func (s *Source) firstSighting(channel, ts string) bool {
	key := channel + "/" + ts
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, at := range s.seen {
		if now.Sub(at) > dedupeTTL {
			delete(s.seen, k)
		}
	}
	if _, ok := s.seen[key]; ok {
		return false
	}
	s.seen[key] = now
	return true
}

// stripMention removes every <@BOTID> from the text, which is what a human meant by
// "@Podium do this".
func (s *Source) stripMention(text string) string {
	if s.mentionRE == nil {
		return strings.TrimSpace(text)
	}
	return strings.TrimSpace(s.mentionRE.ReplaceAllString(text, ""))
}

// userMentionRE is a Slack user mention, <@U123> or <@U123|label>.
var userMentionRE = regexp.MustCompile(`<@([UW][A-Z0-9]+)(?:\|([^>]*))?>`)

// resolveMentions turns every remaining <@U123> into @name, so the model reads — and writes
// into a ticket — the person's name rather than their ID. It runs after stripMention, so the
// bot's own mention is already gone.
func (s *Source) resolveMentions(ctx context.Context, text string) string {
	return userMentionRE.ReplaceAllStringFunc(text, func(m string) string {
		sub := userMentionRE.FindStringSubmatch(m)
		if sub[2] != "" {
			s.mu.Lock()
			s.rememberLocked(sub[2], sub[1])
			s.mu.Unlock()
			return "@" + sub[2]
		}
		return "@" + s.displayName(ctx, sub[1])
	})
}

// FetchTranscript reads the thread, oldest first. The bot's own placeholder and progress
// messages are left out — they are noise, not conversation — and its finals are kept.
func (s *Source) FetchTranscript(ctx context.Context, ref string) ([]conductor.BriefEntry, error) {
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return nil, err
	}
	var out []conductor.BriefEntry
	cursor := ""
	for {
		params := &slack.GetConversationRepliesParameters{
			ChannelID: channel,
			// The thread's PARENT ts. A mention that starts a thread has an empty
			// thread_ts, so the parent is its own ts, which is what Ref carries.
			Timestamp: thread,
			Cursor:    cursor,
			Limit:     repliesPageLimit,
			Inclusive: true,
		}
		msgs, hasMore, next, err := s.readPage(ctx, func() ([]slack.Message, bool, string, error) {
			return s.api.GetConversationRepliesContext(ctx, params)
		})
		if err != nil {
			return nil, fmt.Errorf("slack: read thread %s/%s: %w", channel, thread, err)
		}
		for i := range msgs {
			if entry, ok := s.entry(ctx, msgs[i]); ok {
				out = append(out, entry)
			}
		}
		if !hasMore || next == "" {
			return out, nil
		}
		cursor = next
	}
}

// entry turns one Slack message into a transcript entry, or reports that it is not part of
// the conversation.
func (s *Source) entry(ctx context.Context, msg slack.Message) (conductor.BriefEntry, bool) {
	text := s.resolveMentions(ctx, s.stripMention(msg.Text))
	if text == "" || msg.SubType == "channel_join" || msg.SubType == "channel_leave" {
		return conductor.BriefEntry{}, false
	}
	mine := (s.botID != "" && msg.BotID == s.botID) || (s.botUserID != "" && msg.User == s.botUserID)
	if mine && (isNoise(text) || isSteps(msg)) {
		return conductor.BriefEntry{}, false
	}
	role := conductor.RoleUser
	author := s.displayName(ctx, msg.User)
	if mine {
		role = conductor.RoleAssistant
		if msg.Username != "" {
			author = msg.Username
		}
	}
	return conductor.BriefEntry{
		Role:   role,
		Author: author,
		TS:     conductor.BriefTimestamp(parseTS(msg.Timestamp)),
		Text:   text,
	}, true
}

// isNoise reports whether one of the bot's own messages is scaffolding rather than
// something it said. Slack hands the ⏳ back as its shortcode, so both spellings count.
func isNoise(text string) bool {
	return text == conductor.Placeholder || strings.HasPrefix(text, "⏳") ||
		strings.HasPrefix(text, ":hourglass_flowing_sand:")
}

// isSteps reports whether a message is a steps message (steps.go): one holding a plan.
func isSteps(msg slack.Message) bool {
	for _, b := range msg.Blocks.BlockSet {
		if b.BlockType() == slack.MBTPlan {
			return true
		}
	}
	return false
}

// Post says something new. Text over Slack's per-message limit is split at the last newline
// that fits and posted as consecutive messages; the id returned is the first one's, because
// that is the message progress edits address.
func (s *Source) Post(ctx context.Context, ref string, out conductor.Outbound) (string, error) {
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return "", err
	}
	// The working acknowledgement is the ⏳ reaction, not a chat message. The conductor
	// still offers the placeholder (every source sees the same Post); Slack drops it so
	// the thread never shows "working…", and returns no id so later progress cannot edit
	// a message that was never posted.
	if out.Text == conductor.Placeholder {
		return "", nil
	}
	// The ⏳ and the steps message already say the work is going on, and who is doing it
	// is the conductor's business, not the thread's (handover.go).
	if out.Handoff {
		return "", nil
	}
	// The turn handed the work to a task, whose answer is the answer: what the turn says
	// about handing it over is left unsaid, and the steps stay open for the task.
	if out.Type == conductor.OutFinal && turnsOwn(out) && s.handedOver(ref) {
		return "", nil
	}
	// A progress line is a step in the turn's steps message (steps.go), not a message of
	// its own. No id is returned, so the conductor never addresses an edit to it.
	if out.Type == conductor.OutProgress {
		if handled, err := s.addProgress(ctx, ref, out.Text); handled {
			if err != nil {
				s.logger.WarnContext(ctx, "showing a progress step failed", "ref", ref, "error", err)
			}
			return "", nil
		}
	}
	// Whatever the steps led to is said under them, so they are finished first.
	switch out.Type {
	case conductor.OutFinal, conductor.OutFailure, conductor.OutQuestion:
		s.endSteps(ctx, ref, out.Type == conductor.OutFailure, false)
	}
	if out.Type == conductor.OutQuestion {
		// A turn that asked is waiting on the person, not working.
		s.setSession(ctx, ref, sessionSuspended)
	}
	first := ""
	// Markdown first, then mentions: the mention pass writes <@U…>, which is mrkdwn's own
	// syntax and must not be handed to a Markdown converter afterwards.
	parts := Split(s.linkMentions(toMrkdwn(out.Text)), MaxMessageChars)
	footer := ""
	if out.Type == conductor.OutFinal {
		footer = out.Byline.String()
	}
	if footer != "" && len(parts) > 0 {
		// The byline goes under the last part, which is then a section block and has to fit
		// in one.
		last := parts[len(parts)-1]
		parts = append(parts[:len(parts)-1], Split(last, MaxSectionChars)...)
	}
	for i, part := range parts {
		opts := []slack.MsgOption{slack.MsgOptionTS(thread), slack.MsgOptionText(part, false)}
		if footer != "" && i == len(parts)-1 {
			opts = append(opts, slack.MsgOptionBlocks(bylineBlocks(part, footer)...))
		}
		ts, err := s.write(ctx, func() (string, error) {
			_, ts, err := s.api.PostMessageContext(ctx, channel, opts...)
			return ts, err
		})
		if err != nil {
			return first, fmt.Errorf("slack: post to %s/%s: %w", channel, thread, err)
		}
		if first == "" {
			first = ts
			s.posted(channel, thread)
		}
	}
	return first, nil
}

// bylineBlocks is an answer's last part with its byline under it: the text as a section, the
// byline as a context block, which Slack draws in small grey type. The message's own text
// stays set beside the blocks, for notifications and screen readers.
//
// The byline is a model's name and a person's, neither of them mrkdwn, so the three
// characters Slack reads as markup are escaped rather than trusted.
func bylineBlocks(text, byline string) []slack.Block {
	return []slack.Block{
		slack.NewSectionBlock(slack.NewTextBlockObject(slack.MarkdownType, text, false, false), nil, nil),
		slack.NewContextBlock("", slack.NewTextBlockObject(slack.MarkdownType, escapeMrkdwn(byline), false, false)),
	}
}

// escapeMrkdwn makes text literal in mrkdwn: Slack's own three escapes.
func escapeMrkdwn(text string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(text)
}

// Edit replaces a message this source posted. Only the first part of a split message is
// ever edited, which is what a progress line is.
func (s *Source) Edit(ctx context.Context, ref, msgID string, out conductor.Outbound) error {
	channel, _, _, err := ParseRef(ref)
	if err != nil {
		return err
	}
	if msgID == "" {
		return errors.New("slack: no message to edit")
	}
	text := s.linkMentions(toMrkdwn(out.Text))
	if parts := Split(text, MaxMessageChars); len(parts) > 0 {
		text = parts[0]
	}
	_, err = s.write(ctx, func() (string, error) {
		_, ts, _, err := s.api.UpdateMessageContext(ctx, channel, msgID, slack.MsgOptionText(text, false))
		return ts, err
	})
	if err != nil {
		return fmt.Errorf("slack: edit %s in %s: %w", msgID, channel, err)
	}
	return nil
}

// Attach uploads one file into the thread.
//
// The modern upload flow declares the length before the bytes move, so FileSize and
// Filename are both required and a zero source uploads nothing at all — silently. Both are
// checked here rather than trusted to the library.
func (s *Source) Attach(ctx context.Context, ref string, file conductor.Attachment) error {
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return err
	}
	switch {
	case file.Name == "":
		return errors.New("slack: an attachment needs a file name")
	case file.Size <= 0:
		return fmt.Errorf("slack: attachment %q has no length; slack has to declare it up front", file.Name)
	case file.Body == nil:
		return fmt.Errorf("slack: attachment %q has no body", file.Name)
	}
	_, err = s.write(ctx, func() (string, error) {
		// Blocks is deliberately unset: the library drops it whenever InitialComment is
		// non-empty, and a comment is what a human reads.
		summary, err := s.api.UploadFileContext(ctx, slack.UploadFileParameters{
			Reader:          file.Body,
			Filename:        file.Name,
			FileSize:        int(file.Size),
			Title:           file.Name,
			Channel:         channel,
			ThreadTimestamp: thread,
		})
		if err != nil {
			return "", err
		}
		return summary.ID, nil
	})
	if err != nil {
		return fmt.Errorf("slack: upload %s to %s/%s: %w", file.Name, channel, thread, err)
	}
	return nil
}

// React shows a turn's state. Where the workspace does agent sessions that is the session's
// alone (session.go): Slack's own "working" with its Stop while the turn runs, then the steps
// message and the answer; nothing goes on the message. Where it does not, the state is a
// reaction on the message that started the turn: ⏳, then ✅ or ❌. "Already reacted" and "no
// reaction" are both fine outcomes and not errors.
//
// Only the running mark is ever removed, and only by the outcome that replaces it. A turn's
// reactions go on the message that TRIGGERED it — a message a human has just sent, which is
// a different message every turn — so nothing of this bot's can already be on it, and the state machine
// is only ever working → done | failed.
func (s *Source) React(ctx context.Context, ref string, kind conductor.Reaction) error {
	channel, thread, trigger, err := ParseRef(ref)
	if err != nil {
		return err
	}
	item := slack.NewRefToMessage(channel, trigger)
	var add string
	switch kind {
	case conductor.ReactionWorking:
		return s.working(ctx, ref, item)
	case conductor.ReactionDone:
		add = emojiDone
	case conductor.ReactionFailed:
		add = emojiFailed
	case conductor.ReactionRefused:
		// Nothing ran, so there is no working reaction to take off.
		return s.refuse(ctx, channel, thread, trigger, item)
	case conductor.ReactionDeclined:
		// A playbook kept from a known person: the thread already says why, so only mark it.
		// Not refuse, whose private note tells a stranger to sign in.
		if err := s.api.AddReactionContext(ctx, emojiRefused, item); err != nil && !isBenignReactionError(err) {
			return fmt.Errorf("slack: react %s on %s: %w", emojiRefused, trigger, err)
		}
		return nil
	case conductor.ReactionAwaiting:
		// The question is in the thread; keep the working emoji so the mention still
		// looks in-flight rather than done. The session waits on the person.
		s.setSession(ctx, ref, sessionSuspended)
		return nil
	default:
		return fmt.Errorf("slack: %q is not a reaction", kind)
	}
	// A turn that handed its work to a task is not done until the task answers: the steps
	// stay open, the session (or the ⏳) stays, and the outcome is shown then (handover.go).
	hold, failed := s.holdOutcome(ref)
	if hold {
		return nil
	}
	if failed && kind == conductor.ReactionDone {
		kind, add = conductor.ReactionFailed, emojiFailed
	}
	s.endSteps(ctx, ref, kind == conductor.ReactionFailed, true)
	defer func() {
		if !s.setSession(ctx, ref, sessionActive) {
			s.thinking(ctx, ref, false)
		}
	}()
	shown := s.outcomeShown(ref)
	if shown == outcomeSession {
		// Slack's session said it was working, and the answer says how it went.
		return nil
	}
	if _, err := s.write(ctx, func() (string, error) {
		return "", s.api.RemoveReactionContext(ctx, emojiWorking, item)
	}); err != nil && !isBenignReactionError(err) {
		s.logger.DebugContext(ctx, "removing the working reaction failed",
			"emoji", emojiWorking, "error", err)
	}
	if shown == outcomeClear {
		return nil
	}
	if _, err := s.write(ctx, func() (string, error) {
		return "", s.api.AddReactionContext(ctx, add, item)
	}); err != nil && !isBenignReactionError(err) {
		return fmt.Errorf("slack: react %s on %s: %w", add, trigger, err)
	}
	return nil
}

// working says a turn has started. A processing session is what puts Slack's "working" and
// its Stop beside the thread, and where it holds, that is all: ⏳ on the message would say the
// same thing twice. A workspace without sessions, or a session that failed to start, gets the
// ⏳ — the one thing there that says somebody was heard — and, without sessions, the older
// "is thinking…" status.
func (s *Source) working(ctx context.Context, ref string, item slack.ItemRef) error {
	got := s.moveSession(ctx, ref, sessionProcessing)
	if got == sessionShown {
		return nil
	}
	s.markReacted(ref)
	if _, err := s.write(ctx, func() (string, error) {
		return "", s.api.AddReactionContext(ctx, emojiWorking, item)
	}); err != nil && !isBenignReactionError(err) {
		return fmt.Errorf("slack: react %s on %s: %w", emojiWorking, item.Timestamp, err)
	}
	if got == sessionsUnavailable {
		s.thinking(ctx, ref, true)
	}
	return nil
}

// markReacted notes that ref's turn shows its state as reactions, so its outcome replaces the
// ⏳ rather than leaving it there for good.
func (s *Source) markReacted(ref string) {
	now := time.Now()
	s.stepsMu.Lock()
	defer s.stepsMu.Unlock()
	for key, at := range s.reacting {
		if now.Sub(at) > stepsTTL {
			delete(s.reacting, key)
		}
	}
	if s.reacting == nil {
		s.reacting = map[string]time.Time{}
	}
	s.reacting[ref] = now
}

// outcome is how a turn's end shows on the message that started it.
type outcome int

const (
	// outcomeSession is nothing on the message: Slack's session showed the turn working.
	outcomeSession outcome = iota
	// outcomeClear takes the ⏳ off and adds nothing: the turn may have had one, but the
	// workspace does sessions, where an outcome is not a reaction.
	outcomeClear
	// outcomeReact replaces the ⏳ with ✅ or ❌: the turn's state is reactions.
	outcomeReact
)

// outcomeShown reports, once, how ref's turn shows its end. A turn that put ⏳ on its message,
// or that ran where sessions are refused, replaces it. A turn whose session this process
// started shows nothing.
//
// A turn this process never saw start has neither: one recovered after a restart, which is
// finished without being started again. The process before may have put ⏳ on it — every
// turn got one before sessions replaced them, and a turn whose session failed to start still
// does — so its ⏳ always comes off; taking off one that is not there is "no_reaction". Its
// ✅ or ❌ follows only while this process does not know the workspace does sessions:
// sessionsOff starts false and is only set by a new turn's refused session, so waiting for it
// would leave a workspace without sessions with a ⏳ and no outcome. Where that guesses wrong,
// a workspace with sessions gets a ✅ or ❌ it did not need.
func (s *Source) outcomeShown(ref string) outcome {
	s.stepsMu.Lock()
	_, marked := s.reacting[ref]
	delete(s.reacting, ref)
	known := false
	if channel, thread, _, err := ParseRef(ref); err == nil {
		_, known = s.sessions[channel+"/"+thread]
	}
	s.stepsMu.Unlock()
	switch {
	case marked || s.sessionsOff.Load():
		return outcomeReact
	case known:
		return outcomeSession
	case s.sessionsOn.Load():
		return outcomeClear
	default:
		return outcomeReact
	}
}

// refuse tells somebody who is not in Podium, privately, that their mention will not be acted
// on: a note only they see, where they asked. Where that cannot be sent — the message or its
// author cannot be read back — the 🚫 on their message says it instead.
func (s *Source) refuse(ctx context.Context, channel, thread, trigger string, item slack.ItemRef) error {
	if user := s.authorOf(ctx, channel, thread, trigger); user != "" {
		opts := []slack.MsgOption{slack.MsgOptionText(refusedText(s.appName(ctx), s.signIn), false)}
		if thread != trigger {
			// Said in a thread: the note goes where they are reading. A mention at the top of a
			// channel is answered in the channel, not in a thread of its own.
			opts = append(opts, slack.MsgOptionTS(thread))
		}
		_, err := s.write(ctx, func() (string, error) {
			return s.api.PostEphemeralContext(ctx, channel, user, opts...)
		})
		if err == nil {
			return nil
		}
		s.logger.InfoContext(ctx, "telling somebody privately that they are not in podium failed; reacting instead",
			"channel", channel, "error", err)
	}
	if _, err := s.write(ctx, func() (string, error) {
		return "", s.api.AddReactionContext(ctx, emojiRefused, item)
	}); err != nil && !isBenignReactionError(err) {
		return fmt.Errorf("slack: react %s on %s: %w", emojiRefused, trigger, err)
	}
	return nil
}

// authorOf is the Slack user who wrote the message trigger in thread, or "" when it cannot be
// read back. A refusal is rare, so it is asked for rather than remembered for every message.
func (s *Source) authorOf(ctx context.Context, channel, thread, trigger string) string {
	params := &slack.GetConversationRepliesParameters{
		ChannelID: channel, Timestamp: thread, Oldest: trigger, Latest: trigger, Inclusive: true, Limit: 2,
	}
	msgs, _, _, err := s.readPage(ctx, func() ([]slack.Message, bool, string, error) {
		return s.api.GetConversationRepliesContext(ctx, params)
	})
	if err != nil {
		s.logger.DebugContext(ctx, "reading a refused message's author failed", "channel", channel, "error", err)
		return ""
	}
	for _, m := range msgs {
		// The thread's opening message comes back whatever the bounds, so match the one asked for.
		if m.Timestamp == trigger && m.BotID == "" {
			return m.User
		}
	}
	return ""
}

// isBenignReactionError reports whether Slack refused a reaction change because the world
// is already the way we asked for.
func isBenignReactionError(err error) bool {
	msg := err.Error()
	return strings.Contains(msg, "already_reacted") ||
		strings.Contains(msg, "no_reaction") ||
		strings.Contains(msg, "message_not_found")
}

// ChannelInfo is one Slack channel as ListChannels reports it.
type ChannelInfo struct {
	ID   string
	Name string
}

// ListChannels pages the conversations the bot is in. It is how the Channels screen seeds
// the catalogue before the first mention. Archived channels are left out.
func (s *Source) ListChannels(ctx context.Context) ([]ChannelInfo, error) {
	var out []ChannelInfo
	cursor := ""
	for {
		params := &slack.GetConversationsParameters{
			Cursor:          cursor,
			ExcludeArchived: true,
			Limit:           200,
			Types:           []string{"public_channel", "private_channel"},
		}
		page, next, err := s.readConversations(ctx, params)
		if err != nil {
			return nil, fmt.Errorf("slack: list channels: %w", err)
		}
		for _, ch := range page {
			if ch.ID == "" {
				continue
			}
			name := ch.Name
			out = append(out, ChannelInfo{ID: ch.ID, Name: name})
			s.mu.Lock()
			if name != "" {
				s.channels[ch.ID] = name
			}
			s.privacy[ch.ID] = privacyOf(ch)
			s.mu.Unlock()
		}
		if next == "" {
			return out, nil
		}
		cursor = next
	}
}

// channelName resolves a channel ID to the name a human typed, cached for the process's
// life. A failure is not worth failing a turn over: the ID is a usable name and the
// inbound event still fires.
func (s *Source) channelName(ctx context.Context, channel string) string {
	if channel == "" {
		return ""
	}
	s.mu.Lock()
	name, ok := s.channels[channel]
	s.mu.Unlock()
	if ok {
		return name
	}
	info, err := s.readConversation(ctx, func() (*slack.Channel, error) {
		return s.api.GetConversationInfoContext(ctx, &slack.GetConversationInfoInput{ChannelID: channel})
	})
	if err != nil {
		s.logger.DebugContext(ctx, "resolving a slack channel name failed", "channel", channel, "error", err)
		return ""
	}
	s.mu.Lock()
	s.privacy[channel] = privacyOf(*info)
	s.mu.Unlock()
	name = info.Name
	if name == "" && info.IsIM {
		name = s.displayName(ctx, info.User)
	}
	if name == "" {
		return ""
	}
	s.mu.Lock()
	s.channels[channel] = name
	s.mu.Unlock()
	return name
}

// channelPrivacy is what Slack says about whether channel is public, cached with its name for
// the process's life. "" when Slack did not say: the share dialog then guesses from the id.
func (s *Source) channelPrivacy(ctx context.Context, channel string) string {
	if channel == "" {
		return ""
	}
	s.mu.Lock()
	p, ok := s.privacy[channel]
	s.mu.Unlock()
	if ok {
		return p
	}
	info, err := s.readConversation(ctx, func() (*slack.Channel, error) {
		return s.api.GetConversationInfoContext(ctx, &slack.GetConversationInfoInput{ChannelID: channel})
	})
	if err != nil {
		s.logger.DebugContext(ctx, "resolving a slack channel's privacy failed", "channel", channel, "error", err)
		return ""
	}
	p = privacyOf(*info)
	s.mu.Lock()
	s.privacy[channel] = p
	s.mu.Unlock()
	return p
}

// privacyOf reads a conversation's privacy off what conversations.info and
// conversations.list return. A DM and a group DM are private by nature; is_private is the rest.
func privacyOf(ch slack.Channel) string {
	switch {
	case ch.IsIM:
		return conductor.ChannelIM
	case ch.IsMpIM:
		return conductor.ChannelMPIM
	case ch.IsPrivate:
		return conductor.ChannelPrivate
	default:
		return conductor.ChannelPublic
	}
}

// displayName resolves a user ID to something a human wrote, cached for the process's life.
// A failure is not worth failing a turn over: the ID is a usable name.
func (s *Source) displayName(ctx context.Context, user string) string {
	if user == "" {
		return "unknown"
	}
	s.mu.Lock()
	name, ok := s.users[user]
	s.mu.Unlock()
	if ok {
		return name
	}
	info, err := s.readUser(ctx, func() (*slack.User, error) { return s.api.GetUserInfoContext(ctx, user) })
	if err != nil {
		s.logger.DebugContext(ctx, "resolving a slack display name failed", "user", user, "error", err)
		return user
	}
	name = firstNonEmpty(info.Profile.DisplayName, info.RealName, info.Name, user)
	s.mu.Lock()
	s.users[user] = name
	s.rememberAccountLocked(user, info)
	s.rememberLocked(name, user)
	s.mu.Unlock()
	return name
}

// accountTTL is how long what users.info said about a speaker is trusted. The display name is
// cached for the process's life because a stale name is harmless; whether somebody is still a
// full member of the workspace is not, so it is asked again after this.
const accountTTL = 10 * time.Minute

// slackAccount is one speaker as the identity check saw them.
type slackAccount struct {
	// login is the verified workspace email, the candidate the conductor matches to a
	// Podium login. Empty when any check failed.
	login string
	// externalID is the identities key, "<team>/<user>".
	externalID string
	avatar     string
	at         time.Time
}

// account is what Slack proves about user: refreshed with users.info once accountTTL has
// passed. A user Slack will not describe is nobody: no login.
func (s *Source) account(ctx context.Context, user string) slackAccount {
	if user == "" {
		return slackAccount{}
	}
	s.mu.Lock()
	acct, ok := s.accounts[user]
	team := s.botTeamID
	s.mu.Unlock()
	if ok && time.Since(acct.at) < accountTTL {
		return acct
	}
	info, err := s.readUser(ctx, func() (*slack.User, error) { return s.api.GetUserInfoContext(ctx, user) })
	if err != nil {
		s.logger.DebugContext(ctx, "checking a slack speaker's account failed", "user", user, "error", err)
		return slackAccount{externalID: team + "/" + user}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, named := s.users[user]; !named {
		name := firstNonEmpty(info.Profile.DisplayName, info.RealName, info.Name, user)
		s.users[user] = name
		s.rememberLocked(name, user)
	}
	return s.rememberAccountLocked(user, info)
}

// rememberAccountLocked records what the identity check makes of info. s.mu must be held.
func (s *Source) rememberAccountLocked(user string, info *slack.User) slackAccount {
	team := firstNonEmpty(info.TeamID, s.botTeamID)
	acct := slackAccount{
		login:      verifiedEmail(info, s.botTeamID, s.botEnterpriseID, s.teams...),
		externalID: team + "/" + user,
		avatar:     info.Profile.Image72,
		at:         time.Now(),
	}
	if s.accounts == nil {
		s.accounts = map[string]slackAccount{}
	}
	s.accounts[user] = acct
	return acct
}

// verifiedEmail is the workspace email a Slack user may be matched to a Podium login by, or
// empty. Every check here is about who could be pretending: a guest, a Slack Connect partner,
// or another workspace's user can each have an email on our domain, and a match would run a
// turn with a real person's secrets. So the user must be:
//
//   - a member of the bot's own workspace, or of its Enterprise Grid org, or of a workspace
//     or org PODIUM_SLACK_TEAM_IDS names (unknown workspace and no list: nobody matches — a
//     bot that has not run auth.test proves nothing);
//   - not a Slack Connect stranger, not a single- or multi-channel guest, not deactivated,
//     not a bot or an app;
//   - holding an email Slack says they confirmed.
//
// The conductor then checks the domain and that the email is a login that has signed in.
func verifiedEmail(info *slack.User, team, enterprise string, also ...string) string {
	if info == nil || (team == "" && len(also) == 0) {
		return ""
	}
	sameWorkspace := (team != "" && info.TeamID == team) ||
		(enterprise != "" && info.Enterprise.EnterpriseID == enterprise)
	for _, id := range also {
		if id != "" && (info.TeamID == id || info.Enterprise.EnterpriseID == id) {
			sameWorkspace = true
		}
	}
	switch {
	case !sameWorkspace,
		info.IsStranger, info.IsRestricted, info.IsUltraRestricted,
		info.Deleted, info.IsBot, info.IsAppUser,
		!info.IsEmailConfirmed:
		return ""
	}
	return podiumLogin(info.Profile.Email)
}

// podiumLogin is a workspace email Podium can match to a Google sign-in. Anything else
// — a Slack user id, a blank profile, a token without users:read.email — is no login,
// and the turn stays on the global MCP list.
func podiumLogin(email string) string {
	email = strings.ToLower(strings.TrimSpace(email))
	at := strings.IndexByte(email, '@')
	if at <= 0 || at != strings.LastIndexByte(email, '@') || at == len(email)-1 {
		return ""
	}
	return email
}

// rememberLocked records that name is user, for linkMentions. s.mu must be held.
func (s *Source) rememberLocked(name, user string) {
	if s.ids == nil {
		s.ids = map[string]string{}
	}
	if prev, ok := s.ids[name]; ok && prev != user {
		s.ids[name] = ""
		return
	}
	s.ids[name] = user
}

// linkMentions turns @name back into <@ID> for every name this source has resolved, so the
// agent can tag someone by the name it was shown. Longest names first, so "@Ana Maria" is
// not taken as "@Ana", and only where the name ends at a word boundary.
func (s *Source) linkMentions(text string) string {
	if !strings.Contains(text, "@") {
		return text
	}
	s.mu.Lock()
	names := make([]string, 0, len(s.ids))
	ids := make(map[string]string, len(s.ids))
	for name, id := range s.ids {
		if id != "" {
			names = append(names, name)
			ids[name] = id
		}
	}
	s.mu.Unlock()
	if len(names) == 0 {
		return text
	}
	sort.Slice(names, func(i, j int) bool { return len(names[i]) > len(names[j]) })
	quoted := make([]string, len(names))
	for i, n := range names {
		quoted[i] = regexp.QuoteMeta(n)
	}
	re := regexp.MustCompile(`(^|[^\w<])@(` + strings.Join(quoted, "|") + `)([^\w]|$)`)
	// ReplaceAll does not overlap matches, so "@a @b" needs a second pass for the boundary
	// character the first match consumed.
	for range 2 {
		text = re.ReplaceAllStringFunc(text, func(m string) string {
			sub := re.FindStringSubmatch(m)
			return sub[1] + "<@" + ids[sub[2]] + ">" + sub[3]
		})
	}
	return text
}

// permalink builds the archive URL of one message without spending an API call on it.
func (s *Source) permalink(channel, ts string) string {
	if s.archiveBase == "" {
		return ""
	}
	return fmt.Sprintf("%s/archives/%s/p%s", s.archiveBase, channel, strings.ReplaceAll(ts, ".", ""))
}

// ---------------------------------------------------------------------------
// refs, text and rate limiting
// ---------------------------------------------------------------------------

// Ref is what the conductor carries around for one turn: the channel, the thread it posts
// into, and the message it reacts on. Three parts rather than two because a reaction goes
// on the triggering message and a reply goes into the thread, and both have to survive a
// restart (the ref is persisted as turns.trigger_ref).
func Ref(channel, thread, trigger string) string {
	return channel + "/" + thread + "/" + trigger
}

// ParseRef splits a Ref.
func ParseRef(ref string) (channel, thread, trigger string, err error) {
	parts := strings.Split(ref, "/")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return "", "", "", fmt.Errorf("slack: %q is not a channel/thread/message ref", ref)
	}
	return parts[0], parts[1], parts[2], nil
}

// sourceKey is a session's identity: the thread, not the message.
func sourceKey(channel, thread string) string { return Kind + ":" + channel + ":" + thread }

// threadOf is the thread a message belongs to. A message that starts a thread has an empty
// thread_ts and is its own parent.
func threadOf(threadTS, ts string) string {
	if threadTS != "" {
		return threadTS
	}
	return ts
}

// parseTS turns a Slack "1725000000.000100" into a time. An unparseable one becomes now,
// which is only ever used for ordering and display.
func parseTS(ts string) time.Time {
	secs, frac, _ := strings.Cut(ts, ".")
	var sec, micro int64
	if _, err := fmt.Sscanf(secs, "%d", &sec); err != nil {
		return time.Now().UTC()
	}
	if frac != "" {
		_, _ = fmt.Sscanf(frac, "%d", &micro)
	}
	return time.Unix(sec, micro*1000).UTC()
}

// Split breaks text into pieces of at most limit characters, preferring the last newline
// that fits so a paragraph is not cut mid-sentence. It counts runes, not bytes: Slack's
// limit is characters and a multi-byte one must never be cut in half.
func Split(text string, limit int) []string {
	if limit <= 0 {
		return []string{text}
	}
	runes := []rune(text)
	if len(runes) <= limit {
		return []string{text}
	}
	var out []string
	for len(runes) > limit {
		cut := limit
		if i := lastIndexRune(runes[:limit], '\n'); i > 0 {
			cut = i
		}
		out = append(out, strings.TrimRight(string(runes[:cut]), "\n"))
		runes = runes[cut:]
		for len(runes) > 0 && runes[0] == '\n' {
			runes = runes[1:]
		}
	}
	if len(runes) > 0 {
		out = append(out, string(runes))
	}
	return out
}

func lastIndexRune(runes []rune, want rune) int {
	for i := len(runes) - 1; i >= 0; i-- {
		if runes[i] == want {
			return i
		}
	}
	return -1
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// call runs one Web API call through the limiter and honours a 429's Retry-After exactly
// once. A second 429 is a real failure rather than something to keep sleeping on.
func call[T any](ctx context.Context, limit *rate.Limiter, fn func() (T, error)) (T, error) {
	var zero T
	for attempt := 0; ; attempt++ {
		if err := limit.Wait(ctx); err != nil {
			return zero, err
		}
		out, err := fn()
		if err == nil {
			return out, nil
		}
		var limited *slack.RateLimitedError
		if attempt > 0 || !errors.As(err, &limited) {
			return zero, err
		}
		select {
		case <-time.After(limited.RetryAfter):
		case <-ctx.Done():
			return zero, ctx.Err()
		}
	}
}

// write is call on the write limiter: everything that changes the conversation. The three
// helpers are named for the limiter they use and not for their arity, because which
// limiter a call belongs on is the only thing about them worth knowing at the call site.
func (s *Source) write(ctx context.Context, fn func() (string, error)) (string, error) {
	return call(ctx, s.writes, fn)
}

// readUser is call on the read limiter, for users.info.
func (s *Source) readUser(ctx context.Context, fn func() (*slack.User, error)) (*slack.User, error) {
	return call(ctx, s.reads, fn)
}

// readConversation is call on the read limiter, for conversations.info.
func (s *Source) readConversation(ctx context.Context, fn func() (*slack.Channel, error)) (*slack.Channel, error) {
	return call(ctx, s.reads, fn)
}

// readConversations is call on the read limiter, for conversations.list.
func (s *Source) readConversations(
	ctx context.Context, params *slack.GetConversationsParameters,
) ([]slack.Channel, string, error) {
	type page struct {
		channels []slack.Channel
		cursor   string
	}
	p, err := call(ctx, s.reads, func() (page, error) {
		channels, cursor, err := s.api.GetConversationsContext(ctx, params)
		return page{channels: channels, cursor: cursor}, err
	})
	return p.channels, p.cursor, err
}

// readPage is call on the read limiter, for the one method that returns four values.
func (s *Source) readPage(
	ctx context.Context, fn func() ([]slack.Message, bool, string, error),
) ([]slack.Message, bool, string, error) {
	type page struct {
		msgs   []slack.Message
		more   bool
		cursor string
	}
	p, err := call(ctx, s.reads, func() (page, error) {
		msgs, more, cursor, err := fn()
		return page{msgs: msgs, more: more, cursor: cursor}, err
	})
	return p.msgs, p.more, p.cursor, err
}

// MirrorKey is the session key a ref belongs to, so the conductor can keep a readable copy
// of this thread in the Podium UI. It is the same key emit builds, out of the same two
// parts of the ref — the channel and the thread, never the triggering message, because the
// copy is of the conversation and not of one turn of it.
func (s *Source) MirrorKey(ref string) (string, bool) {
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return "", false
	}
	return sourceKey(channel, thread), true
}

// DirectMessage writes text to one person, found by their email, in a direct message from
// the bot. It needs users:read.email, which the manifest asks for to know who is speaking.
func (s *Source) DirectMessage(ctx context.Context, email, text string) error {
	user, err := s.readUser(ctx, func() (*slack.User, error) { return s.api.GetUserByEmailContext(ctx, email) })
	if err != nil {
		return fmt.Errorf("slack: find %s: %w", email, err)
	}
	for _, part := range Split(toMrkdwn(text), MaxMessageChars) {
		if _, err := s.write(ctx, func() (string, error) {
			_, ts, err := s.api.PostMessageContext(ctx, user.ID, slack.MsgOptionText(part, false))
			return ts, err
		}); err != nil {
			return fmt.Errorf("slack: message %s: %w", email, err)
		}
	}
	return nil
}
