package slack

// A thread's agent session: Slack's own record of what an agent is doing in a conversation
// (agents.sessions.setStatus). While a turn works the session is "processing", and because
// the app subscribes to agent_session_stopped, Slack shows its own Stop button beside it. A
// Stop arrives as that event, and the conductor stops the conversation's work the way a Stop
// in a Linear agent session does: the turn, the tasks it delegated, and what is queued behind
// it.
//
// Slack does not move a session on by itself — not when the bot posts, and not when somebody
// presses Stop — so every way a turn ends says so: "active" when it is over, "suspended" while
// it waits for an answer to a question.
//
// Only an app declared as an agent (the manifest's agent_view) may create sessions. A
// workspace whose app is not one refuses the first call, and the source then falls back to
// the older "is thinking…" status (thinking in steps.go) for good, which has no Stop.
//
// slack-go v0.29.0 knows neither the method nor the event, so the method is a form POST of
// its own and the event is registered with slackevents below.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/slack-go/slack"
	"github.com/slack-go/slack/slackevents"
)

// The session statuses this source sets. "closed" is never set: a thread can always be
// spoken in again.
const (
	sessionProcessing = "processing"
	sessionSuspended  = "suspended"
	sessionActive     = "active"
)

// sessionRefresh is how often a processing session is said again while the turn works.
// Slack ends a processing session it has not heard about for an hour.
const sessionRefresh = 30 * time.Minute

// sessionCallTimeout bounds one agents.sessions.setStatus call.
const sessionCallTimeout = 10 * time.Second

// agentSessionStoppedType is the event Slack sends when somebody presses Stop.
const agentSessionStoppedType = "agent_session_stopped"

// AgentSessionStoppedEvent is somebody pressing Slack's Stop on a thread's session.
// StreamingMessageTS lists streamed messages Slack stopped; this source posts none.
type AgentSessionStoppedEvent struct {
	Type               string   `json:"type"`
	Channel            string   `json:"channel"`
	ThreadTS           string   `json:"thread_ts"`
	User               string   `json:"user"`
	EventTS            string   `json:"event_ts"`
	StreamingMessageTS []string `json:"streaming_message_ts"`
}

func init() {
	// slackevents refuses an inner event type it has no mapping for, and socketmode then
	// drops the request with a parse error. Registering the type is what lets the Stop in.
	slackevents.EventsAPIInnerEventMapping[slackevents.EventsAPIType(agentSessionStoppedType)] = AgentSessionStoppedEvent{}
}

// Stopper stops the work of one conversation, named by its source key, for the Slack account
// that pressed Stop: speakerID is its identities key, email the address Slack verified, and
// author and avatar their Slack name and picture, which resolving the account records. It
// decides whether that account is a Podium login — the rule a mention passes — and returns
// ErrNotMember when it is not; otherwise it is the conductor's CancelSessionTurn, and reports
// whether anything was stopped.
type Stopper func(ctx context.Context, sourceKey, speakerID, email, author, avatar string) (bool, error)

// ErrNotMember is a Stop from a Slack account that is not a Podium login.
var ErrNotMember = errors.New("not in podium")

// SetStopper attaches what a Stop in Slack calls. Called before Run; nil leaves a Stop doing
// nothing but ending the session's processing status.
func (s *Source) SetStopper(stop Stopper) { s.stop = stop }

// threadSession is what this source last told Slack about one thread's session.
type threadSession struct {
	status string
	at     time.Time
}

// sessionResult is what one attempt to move a thread's session came to.
type sessionResult int

const (
	// sessionShown is Slack holding the status asked for, or nothing having been needed.
	sessionShown sessionResult = iota
	// sessionFailed is this one call failing; the workspace does sessions otherwise.
	sessionFailed
	// sessionsUnavailable is a workspace or an app that does not do agent sessions at all.
	sessionsUnavailable
)

// setSession moves a thread's session to status. It reports false when the workspace does
// not do agent sessions, so the caller falls back to the "is thinking…" status. A session is
// only created by processing: suspending or ending one this source never started is nothing
// to do.
func (s *Source) setSession(ctx context.Context, ref, status string) bool {
	return s.moveSession(ctx, ref, status) != sessionsUnavailable
}

// moveSession is setSession, telling a call that failed apart from one Slack holds: the working
// mark needs to know whether Slack is showing the turn, and a session that failed to start is
// not showing anything.
func (s *Source) moveSession(ctx context.Context, ref, status string) sessionResult {
	if s.sessionsOff.Load() {
		return sessionsUnavailable
	}
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return sessionFailed
	}
	key := channel + "/" + thread
	s.stepsMu.Lock()
	cur, known := s.sessions[key]
	switch {
	case !known && status != sessionProcessing:
		s.stepsMu.Unlock()
		return sessionShown
	case known && cur.status == status && (status != sessionProcessing || time.Since(cur.at) < sessionRefresh):
		s.stepsMu.Unlock()
		return sessionShown
	}
	if s.sessions == nil {
		s.sessions = map[string]threadSession{}
	}
	if status == sessionActive {
		delete(s.sessions, key)
	} else {
		s.sessions[key] = threadSession{status: status, at: time.Now()}
	}
	s.stepsMu.Unlock()

	_, err = s.write(ctx, func() (string, error) {
		return "", s.sessionStatus(ctx, channel, thread, status)
	})
	if err == nil {
		s.sessionsOn.Store(true)
		return sessionShown
	}
	var resp slack.SlackErrorResponse
	if errors.As(err, &resp) && sessionsRefused(resp.Err) {
		s.stepsMu.Lock()
		delete(s.sessions, key)
		s.stepsMu.Unlock()
		if !s.sessionsOff.Swap(true) {
			s.logger.InfoContext(ctx, "slack refused agent sessions; there is no Stop button in Slack "+
				"until the app is declared as an agent (agent_view) and reinstalled, and a turn's state "+
				"shows as reactions on the message instead", "error", resp.Err)
		}
		return sessionsUnavailable
	}
	s.logger.WarnContext(ctx, "setting the slack agent session's status failed",
		"channel", channel, "thread", thread, "status", status, "error", err)
	return sessionFailed
}

// resumeSession puts a suspended session back to processing when the turn carries on, and
// says a long turn's processing again before Slack lets it lapse. It never starts a session:
// that is the working reaction's.
func (s *Source) resumeSession(ctx context.Context, ref string) {
	channel, thread, _, err := ParseRef(ref)
	if err != nil {
		return
	}
	s.stepsMu.Lock()
	cur, known := s.sessions[channel+"/"+thread]
	s.stepsMu.Unlock()
	if known && (cur.status != sessionProcessing || time.Since(cur.at) >= sessionRefresh) {
		s.setSession(ctx, ref, sessionProcessing)
	}
}

// sessionsRefused reports whether an error means this workspace or this app does not do
// agent sessions at all, rather than that one call failed.
func sessionsRefused(code string) bool {
	switch code {
	case "feature_disabled", "unknown_method", "missing_scope", "no_permission",
		"access_denied", "not_allowed_token_type", "method_deprecated":
		return true
	}
	return false
}

// sessionStatus is agents.sessions.setStatus.
func (s *Source) sessionStatus(ctx context.Context, channel, thread, status string) error {
	ctx, cancel := context.WithTimeout(ctx, sessionCallTimeout)
	defer cancel()
	form := url.Values{"channel_id": {channel}, "thread_ts": {thread}, "status": {status}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.apiBase+"agents.sessions.setStatus",
		strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Authorization", "Bearer "+s.botToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode == http.StatusTooManyRequests {
		retry, _ := time.ParseDuration(res.Header.Get("Retry-After") + "s")
		return &slack.RateLimitedError{RetryAfter: retry}
	}
	var out struct {
		OK       bool   `json:"ok"`
		Error    string `json:"error"`
		Warning  string `json:"warning"`
		Metadata struct {
			Warnings []string `json:"warnings"`
		} `json:"response_metadata"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return fmt.Errorf("agents.sessions.setStatus: %s: %w", res.Status, err)
	}
	if !out.OK {
		return slack.SlackErrorResponse{Err: out.Error}
	}
	warnings := append(strings.Split(out.Warning, ","), out.Metadata.Warnings...)
	for _, w := range warnings {
		if strings.TrimSpace(w) == "missing_agent_session_stopped_event_subscription" && !s.stopWarned.Swap(true) {
			s.logger.WarnContext(ctx, "slack shows no Stop button: the app is not subscribed to "+
				agentSessionStoppedType+"; add it to the app's bot events and reinstall")
		}
	}
	return nil
}

// sessionStopped is somebody pressing Stop. Only a person the conductor would take a mention
// from may stop the work (the Stopper decides): anybody else's Stop is ignored, and the
// session stays processing because the work goes on.
func (s *Source) sessionStopped(ctx context.Context, ev *AgentSessionStoppedEvent) {
	if ev.Channel == "" || ev.ThreadTS == "" {
		return
	}
	ref := Ref(ev.Channel, ev.ThreadTS, ev.ThreadTS)
	acct := s.account(ctx, ev.User)
	if acct.login == "" {
		s.logger.InfoContext(ctx, "ignored a slack Stop from somebody who is not a Podium member",
			"channel", ev.Channel, "thread", ev.ThreadTS, "user", ev.User)
		return
	}
	if s.stop == nil {
		s.logger.WarnContext(ctx, "a slack Stop arrived with nothing to stop the work", "channel", ev.Channel)
		s.setSession(ctx, ref, sessionActive)
		return
	}
	key := sourceKey(ev.Channel, ev.ThreadTS)
	if s.review != nil {
		// A thread bound to a pull request is that PR's conversation.
		if bound, ok, err := s.review.LookupSlack(ctx, ev.Channel+"/"+ev.ThreadTS); err != nil {
			s.logger.WarnContext(ctx, "github: looking up a slack review bind failed", "error", err)
		} else if ok {
			key = bound
		}
	}
	stopped, err := s.stop(ctx, key, acct.externalID, acct.login, s.displayName(ctx, ev.User), acct.avatar)
	if errors.Is(err, ErrNotMember) {
		s.logger.InfoContext(ctx, "ignored a slack Stop from somebody who is not a Podium member",
			"source_key", key, "user", ev.User)
		return
	}
	if err != nil {
		s.logger.WarnContext(ctx, "stopping the work a slack Stop asked for failed",
			"source_key", key, "error", err)
		return
	}
	s.logger.InfoContext(ctx, "stopped a slack conversation's work at its Stop",
		"source_key", key, "user", ev.User, "stopped", stopped)
	// The turn's own end moves the session on too, but the button goes now; and when nothing
	// was running, nothing else would.
	s.setSession(ctx, ref, sessionActive)
}

// StopReason is what the control plane records as why a task Slack's Stop cancelled was
// cancelled. The Stopper adds the login of whoever pressed it.
const StopReason = "stopped from Slack"
