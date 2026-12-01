package slack

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/podium-ade/podium/internal/agent/store"
)

const (
	anaLookup = `{"ok":true,"user":{"id":"UANA","team_id":"T1","name":"ana","is_email_confirmed":true,"profile":{"email":"ana@acme.com","display_name":"Ana"}}}`
	benLookup = `{"ok":true,"user":{"id":"UBEN","team_id":"T1","name":"ben","is_email_confirmed":true,"profile":{"email":"ben@acme.com","display_name":"Ben"}}}`
	guestAna  = `{"ok":true,"user":{"id":"UANA","team_id":"T1","is_restricted":true,"is_email_confirmed":true,"profile":{"email":"ana@acme.com"}}}`
	noSuchOne = `{"ok":false,"error":"users_not_found"}`

	publicInfo  = `{"ok":true,"channel":{"id":"CINC","name":"incidents"}}`
	privateInfo = `{"ok":true,"channel":{"id":"GSEC","name":"security","is_private":true}}`
	// The channels the answer is posted in, which are asked about first.
	generalInfo = `{"ok":true,"channel":{"id":"CGEN","name":"general"}}`
	teamInfo    = `{"ok":true,"channel":{"id":"GTEAM","name":"team","is_private":true}}`
	dmInfo      = `{"ok":true,"channel":{"id":"DANA","is_im":true,"user":"UANA"}}`

	incidentThread = `{"ok":true,"has_more":false,"messages":[` +
		`{"type":"message","user":"UANA","text":"the *db* fell over at 3","ts":"1700000000.000100","thread_ts":"1700000000.000100"},` +
		`{"type":"message","user":"UBEN","text":"fixed it, <@UANA> has the details","ts":"1700000001.000200","thread_ts":"1700000000.000100"}]}`
)

// incidentLink is a link to the incidents thread, as a reply's "Copy link" gives it.
const incidentLink = "https://podium.slack.com/archives/CINC/p1700000001000200?thread_ts=1700000000.000100&cid=CINC"

func members(ids ...string) string {
	return `{"ok":true,"members":["` + strings.Join(ids, `","`) + `"],"response_metadata":{"next_cursor":""}}`
}

func threadsFor(t *testing.T, f *fakeSlack, st ThreadsStore) *Threads {
	t.Helper()
	s := testSource(t, f)
	s.botTeamID = "T1"
	s.users["UANA"] = "Ana"
	s.users["UBEN"] = "Ben"
	return &Threads{Current: func() *Source { return s }, Store: st}
}

func TestALinkedThreadIsBriefedInto(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	f.reply("conversations.info", generalInfo)
	f.reply("conversations.info", publicInfo)
	f.reply("conversations.replies", incidentThread)
	f.reply("conversations.info", publicInfo)
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CGEN:1700000099.000000",
		"can you shape the report on what was said here: "+incidentLink+"?")

	require.Len(t, out, 1)
	assert.Zero(t, withheld)
	got := out[0]
	assert.Equal(t, incidentLink, got.URL)
	assert.Equal(t, "incidents", got.Channel)
	require.Len(t, got.Messages, 2)
	assert.Equal(t, "Ana", got.Messages[0].Author)
	assert.Equal(t, "the **db** fell over at 3", got.Messages[0].Text, "Slack's mrkdwn is read as Markdown")
	assert.Equal(t, "fixed it, @Ana has the details", got.Messages[1].Text)
	assert.Equal(t, "2023-11-14T22:13:21Z", got.Messages[1].At)
	assert.Equal(t, "1700000000.000100", f.form(t, "conversations.replies", 0).Get("ts"),
		"the thread is read from its parent, which the reply's link names")
	assert.NotContains(t, f.methods(), "chat.postMessage", "a linked thread is read, never answered")
	assert.NotContains(t, f.methods(), "reactions.add")
}

func TestAPrivateThreadIsNotBriefedWhereSomebodyCannotReadIt(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	f.reply("conversations.info", teamInfo)
	f.reply("conversations.info", privateInfo)
	f.reply("conversations.members", members("UANA", "UBOT"))         // #security: Ana is in it
	f.reply("conversations.members", members("UANA", "UBEN", "UBOT")) // #team: Ben is not in #security
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:GTEAM:1700000099.000000",
		"see https://podium.slack.com/archives/GSEC/p1700000000000100")

	assert.Empty(t, out)
	assert.Equal(t, 1, withheld)
	assert.NotContains(t, f.methods(), "conversations.replies", "nothing is read that will not be briefed")
}

func TestAPrivateThreadIsBriefedWhereEverybodyCanReadIt(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	f.reply("conversations.info", dmInfo)
	f.reply("conversations.info", privateInfo)
	f.reply("conversations.members", members("UANA", "UBEN", "UBOT")) // #security
	f.reply("conversations.members", members("UANA", "UBOT"))         // Ana's DM with the bot
	f.reply("conversations.replies", incidentThread)
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:DANA:1700000099.000000",
		"see https://podium.slack.com/archives/GSEC/p1700000000000100")

	require.Len(t, out, 1)
	assert.Zero(t, withheld)
}

// A public channel is read by anybody in the workspace, not only by its members, so a private
// thread is not quoted into one even when every member of it is in the thread's channel.
func TestAPrivateThreadIsNotBriefedIntoAPublicChannel(t *testing.T) {
	for name, info := range map[string]string{"a public channel": generalInfo, "Slack will not say": `{"ok":false,"error":"channel_not_found"}`} {
		t.Run(name, func(t *testing.T) {
			f := newFakeSlack(t)
			f.reply("users.lookupByEmail", anaLookup)
			f.reply("conversations.info", info)
			f.reply("conversations.info", privateInfo)
			f.reply("conversations.members", members("UANA", "UBOT")) // #security
			f.reply("conversations.members", members("UANA", "UBOT")) // #general has only Ana in it
			th := threadsFor(t, f, nil)

			out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CGEN:1700000099.000000",
				"https://podium.slack.com/archives/GSEC/p1700000000000100")

			assert.Empty(t, out)
			assert.Equal(t, 1, withheld)
			assert.Equal(t, "CGEN", f.form(t, "conversations.info", 0).Get("channel"), "the answer's channel is asked about")
			assert.NotContains(t, f.methods(), "conversations.replies")
		})
	}
}

func TestAPublicChannelsOwnThreadsAreBriefedIntoIt(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	f.reply("conversations.info", publicInfo)
	f.reply("conversations.replies", incidentThread)
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CINC:1700000099.000000",
		"like we said in https://podium.slack.com/archives/CINC/p1700000000000100")

	require.Len(t, out, 1)
	assert.Zero(t, withheld)
}

func TestThePersonAskingMustBeAbleToReadIt(t *testing.T) {
	for name, lookup := range map[string]string{"a guest": guestAna, "nobody in Slack": noSuchOne} {
		t.Run(name, func(t *testing.T) {
			f := newFakeSlack(t)
			f.reply("users.lookupByEmail", lookup)
			th := threadsFor(t, f, nil)

			out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CGEN:1700000099.000000", incidentLink)

			assert.Empty(t, out)
			assert.Equal(t, 1, withheld)
			assert.NotContains(t, f.methods(), "conversations.replies")
		})
	}
}

func TestAPrivateThreadTheAskerIsNotInIsWithheld(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	f.reply("conversations.info", teamInfo)
	f.reply("conversations.info", privateInfo)
	f.reply("conversations.members", members("UBEN", "UBOT"))
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:GTEAM:1700000099.000000",
		"https://podium.slack.com/archives/GSEC/p1700000000000100")

	assert.Empty(t, out)
	assert.Equal(t, 1, withheld)
}

func TestNothingIsBriefedOnAPullRequestOrAnIssue(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "github:acme/api#7", incidentLink)

	assert.Empty(t, out)
	assert.Equal(t, 1, withheld)
}

func TestTheThreadTheTurnIsInIsNotBriefedAgain(t *testing.T) {
	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CINC:1700000000.000100", incidentLink)

	assert.Empty(t, out)
	assert.Zero(t, withheld)
}

func TestALinkToAnotherWorkspaceIsNotALink(t *testing.T) {
	f := newFakeSlack(t)
	th := threadsFor(t, f, nil)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CGEN:1700000099.000000",
		"https://elsewhere.slack.com/archives/CINC/p1700000000000100")

	assert.Empty(t, out)
	assert.Zero(t, withheld)
	assert.Empty(t, f.methods(), "Slack is not asked about a message that links nothing of ours")
}

func TestNoSlackNoThreads(t *testing.T) {
	th := &Threads{Current: func() *Source { return nil }}
	out, withheld := th.Brief(context.Background(), "ana@acme.com", "slack:CGEN:1", incidentLink)
	assert.Empty(t, out)
	assert.Zero(t, withheld)
}

// chatStore is a web chat's readers, as store.ChatReaders reads them.
type chatStore struct {
	chat   store.Chat
	grants []store.ChatGrant
}

func (c chatStore) GetChat(context.Context, string) (store.Chat, error) { return c.chat, nil }
func (c chatStore) ListChatAccess(context.Context, string) ([]store.ChatGrant, error) {
	return c.grants, nil
}
func (c chatStore) ChatParticipants(context.Context, string) ([]store.ChatParticipant, error) {
	return nil, nil
}

func TestAWebChatIsBriefedWhenEveryReaderCanReadIt(t *testing.T) {
	shared := chatStore{
		chat:   store.Chat{ID: "c1", Login: "ana@acme.com", GeneralAccess: store.AccessRestricted},
		grants: []store.ChatGrant{{Login: "ben@acme.com"}},
	}
	t.Run("Ben is in the channel", func(t *testing.T) {
		f := newFakeSlack(t)
		f.reply("users.lookupByEmail", anaLookup)
		f.reply("users.lookupByEmail", benLookup)
		f.reply("conversations.info", privateInfo)
		f.reply("conversations.members", members("UANA", "UBEN", "UBOT"))
		f.reply("conversations.replies", incidentThread)
		th := threadsFor(t, f, shared)

		out, withheld := th.Brief(context.Background(), "ana@acme.com", "chat:c1",
			"https://podium.slack.com/archives/GSEC/p1700000000000100")

		require.Len(t, out, 1)
		assert.Zero(t, withheld)
	})
	t.Run("Ben is not", func(t *testing.T) {
		f := newFakeSlack(t)
		f.reply("users.lookupByEmail", anaLookup)
		f.reply("users.lookupByEmail", benLookup)
		f.reply("conversations.info", privateInfo)
		f.reply("conversations.members", members("UANA", "UBOT"))
		th := threadsFor(t, f, shared)

		out, withheld := th.Brief(context.Background(), "ana@acme.com", "chat:c1",
			"https://podium.slack.com/archives/GSEC/p1700000000000100")

		assert.Empty(t, out)
		assert.Equal(t, 1, withheld)
	})
}

func TestAChatOpenToEveryMemberIsBriefedOnlyWithPublicThreads(t *testing.T) {
	open := chatStore{chat: store.Chat{ID: "c1", Login: "ana@acme.com", GeneralAccess: store.AccessMembers}}

	f := newFakeSlack(t)
	f.reply("users.lookupByEmail", anaLookup)
	f.reply("conversations.info", privateInfo)
	f.reply("conversations.members", members("UANA", "UBOT"))
	f.reply("conversations.info", publicInfo)
	f.reply("conversations.replies", incidentThread)
	th := threadsFor(t, f, open)

	out, withheld := th.Brief(context.Background(), "ana@acme.com", "chat:c1",
		"https://podium.slack.com/archives/GSEC/p1700000000000100 and "+incidentLink)

	require.Len(t, out, 1)
	assert.Equal(t, incidentLink, out[0].URL)
	assert.Equal(t, 1, withheld)
}

func TestThreadLinksAreFoundHoweverTheyWereWritten(t *testing.T) {
	s := testSource(t, newFakeSlack(t))
	text := "first [the outage](https://podium.slack.com/archives/CINC/p1700000000000100), " +
		"then https://podium.slack.com/archives/CINC/p1700000001000200?thread_ts=1700000000.000100&cid=CINC. " +
		"and https://podium.slack.com/archives/GSEC/p1700000005000300?thread_ts=junk, " +
		"not https://podium.slack.com/archives/CINC, nor https://podium.slack.com/archives/CINC/p17"

	links := s.threadLinks(text)

	require.Len(t, links, 2, "the reply's link names the same thread as the first one")
	assert.Equal(t, threadLink{url: "https://podium.slack.com/archives/CINC/p1700000000000100",
		channel: "CINC", ts: "1700000000.000100", thread: "1700000000.000100"}, links[0])
	assert.Equal(t, threadLink{url: "https://podium.slack.com/archives/GSEC/p1700000005000300?thread_ts=junk",
		channel: "GSEC", ts: "1700000005.000300", thread: "1700000005.000300"}, links[1])
}

func TestALongThreadKeepsItsStartAndItsLatest(t *testing.T) {
	f := newFakeSlack(t)
	s := testSource(t, f)
	s.users["UANA"] = "Ana"
	var msgs strings.Builder
	msgs.WriteString(`{"ok":true,"has_more":false,"messages":[`)
	for i := range 40 {
		if i > 0 {
			msgs.WriteString(",")
		}
		msgs.WriteString(`{"type":"message","user":"UANA","text":"` + strings.Repeat("x", 300) + `","ts":"17000000` + string(rune('1'+i/10)) + string(rune('0'+i%10)) + `.000100"}`)
	}
	msgs.WriteString(`]}`)
	f.reply("conversations.replies", msgs.String())

	raw, more, err := s.readThread(context.Background(), "CINC", "1700000010.000100")
	require.NoError(t, err)
	require.False(t, more)
	kept, trimmed := s.threadMessages(context.Background(), raw, 4000, false)

	assert.True(t, trimmed)
	require.Greater(t, len(kept), 2)
	assert.Less(t, len(kept), 40)
	assert.Equal(t, "2023-11-14T22:13:30Z", kept[0].At, "the message that started it is kept")
	assert.Equal(t, raw[len(raw)-1].Timestamp, "17000000"+"49"+".000100", "the fixture's last message")
	assert.Equal(t, "2023-11-14T22:14:09Z", kept[len(kept)-1].At, "and the latest")
}
