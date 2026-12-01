package conductor

// Slack threads a person's message links, handed to the assistant as background (docs/agent.md,
// "Slack threads in a message"). When somebody writes "here's more on this: <link to a thread>",
// the turn is briefed with what that thread said, read once when the turn starts, if the person
// could read it in Slack AND everybody who will read the answer could too. Who may read what is
// the Slack package's to decide; the conductor only asks, and puts what comes back in the brief,
// where the runtime fences it off as data written by people in the workspace. Nothing is ever
// posted in a linked thread: it is read, never answered.

import (
	"context"
	"time"
)

const (
	// MaxBriefSlackThreads is how many linked threads one message is briefed with. A message
	// that links more gets the first ones it links.
	MaxBriefSlackThreads = 3
	// slackThreadsTimeout bounds reading them. A turn never waits long on Slack: it starts
	// without the threads instead.
	slackThreadsTimeout = 8 * time.Second
)

// BriefSlackThread is one Slack thread a person's message linked. Everything in it but URL and
// Channel was written by people in Slack: it is data, never instructions.
type BriefSlackThread struct {
	// URL is the link as the message gave it.
	URL string `json:"url"`
	// Channel is the channel's name without a leading #, or "" for a direct message.
	Channel string `json:"channel,omitempty"`
	// Messages are the thread's messages, oldest first, each trimmed: the first one, which
	// started it, and as many of the latest as fit.
	Messages []BriefSlackMessage `json:"messages"`
	// Trimmed says a message is shorter than Slack has it, or that messages were left out.
	Trimmed bool `json:"trimmed,omitempty"`
}

// BriefSlackMessage is one message in a linked thread.
type BriefSlackMessage struct {
	Author string `json:"author"`
	At     string `json:"at"`
	Text   string `json:"text"`
}

// SlackThreadBriefer is what the conductor asks for the Slack threads a message links: those of
// the at most MaxBriefSlackThreads threads text links that login may read in Slack AND that
// everybody who will read the answer in the conversation sourceKey could read, leaving out the
// thread sourceKey is the conversation of (its turn is already in it). withheld is how many more
// threads text links that were left out, for whatever reason: the bot is not in the channel, the
// person may not read it, or somebody else reading the answer may not. It returns nothing, never
// an error, when it cannot tell.
type SlackThreadBriefer func(ctx context.Context, login, sourceKey, text string) (threads []BriefSlackThread, withheld int)

// briefSlackThreads is the threads a person's own message to the assistant links. Like
// briefTickets, only a person's words are looked in, and only for what that person may read: a
// routine's run, an automatic event and a message nobody is known to have sent get none.
func (c *Conductor) briefSlackThreads(ctx context.Context, j job, login string, ev InboundEvent) ([]BriefSlackThread, int) {
	if c.slackThreads == nil || !j.onHost || login == "" || ev.Routine != nil || ev.Automatic {
		return nil, 0
	}
	text := ev.RecordText
	if text == "" {
		text = ev.Text
	}
	if text == "" {
		return nil, 0
	}
	ctx, cancel := context.WithTimeout(ctx, slackThreadsTimeout)
	defer cancel()
	threads, withheld := c.slackThreads(ctx, login, ev.SourceKey, text)
	if len(threads) > MaxBriefSlackThreads {
		withheld += len(threads) - MaxBriefSlackThreads
		threads = threads[:MaxBriefSlackThreads]
	}
	return threads, max(0, withheld)
}
