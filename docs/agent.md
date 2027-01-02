# The conductor (`podium-agent`)

`podium-agent` is a second long-lived process beside `podium-server`. It holds the bot's
identity, answers what is said to it, and records every turn.

**The whole product in one sentence:** you talk to the **assistant**, and when something needs a
machine it starts a **task** from one of your **playbooks** and reports back.

Those three words each mean exactly one thing, and it is worth fixing them before anything else:

| | What it is | Where it runs |
|---|---|---|
| **Assistant** | Who you talk to. One active definition per conductor: a name, a personality, a model, memory, and a short fixed tool list. The saved definition is the assistant. `profile.yaml` is only the install seed, until the first save. | In this process, on your host. No container, no workspace. |
| **Playbook** | A machine job it can start: an image, tools, repositories, a Docker daemon, a browser, limits, and its own model. `playbooks/<name>.yaml`. | A container on a node. |
| **Task** | One run of a playbook. Has a cost, logs and artifacts. | Same. |

A conversation runs **no playbook**. A Linear agent session is a conversation like a web chat,
whether it was opened by @mentioning Podium or by delegating an issue to it: the assistant
answers it, and delegates what needs a machine. A delegated issue that exactly one playbook's
`linear_teams` and `linear_labels` claim runs that playbook directly, as the session's task,
without asking the assistant. A GitHub pull request is a conversation too, one session per pull request: the
assistant answers what people write on it, and the review is a task of the playbook that names
the pull request's repository in `github_repos`, or else of the one marked `github: true`. On a
conductor with no host runtime there is no assistant, and a Linear delegation or mention runs
the `linear: true` playbook as a task.

It is an ordinary API client of the control plane. It never opens the server's database, never
sees the master key, and never touches Docker.

## What it is not

- **Not a resident model session.** Every inbound message becomes one turn that reads its
  context, works, reports and exits. Nothing about the model is long-lived. Identity, personality
  and memory are; the model context is not.
- **Not a shell.** There is no stdin, exec, attach or port-forward into a running task — see
  [`concepts.md#what-a-task-is-not`](concepts.md). A playbook may opt into **interactive**
  turns (`interactive: true`): the agent asks a question with a tool, the container stays
  up, and the next human message is injected into that same task. Off by default.
- **Not the owner of the conversation.** A Slack thread *is* the conversation. The conductor
  fetches it and hands it to the turn; it stores turn records, not transcripts.
- **Not a log consumer.** It reads a task's `message` events and nothing else. If you want the
  agent's raw output, every failure message carries the task id: `podium logs TASK_ID`.

---

## How a turn works

There are two shapes, and which one you get is decided by the SOURCE rather than by anything a
human picks. A conversation — the web chat, a Slack thread, a pull request, a Linear mention — is
answered here. A piece of work — a Linear issue delegated to Podium, or anything on a conductor
with no host runtime — runs a playbook.

```
somebody says something in a CONVERSATION
  ↓  source (chat, Slack, GitHub, Linear)    normalises it into an InboundEvent; a Linear one says
                                              whether its session was a delegation or a mention
  ↓  Assistant                               the saved definition: the prompt, the model, the skills, the cap
  ↓  UpsertSession                            by source key; sessions.playbook is empty — there is none
  ↓  post "👀 working…"                       before any work starts
  ↓  FetchTranscript                          the conversation so far
  ↓  brief + hostBrief                        runs_on: host, plus the playbooks it may delegate to
  ↓  fork the runtime                         a child of this process, in a jail, with three tools
  ↓  relay                                    over a unix socket, exactly as a task's events are
  ↓  FinishTurn                                and turns.task_id stays empty

somebody speaks with no host runtime to answer, or the Linear poller finds a ticket
  ↓  source (Slack, Linear)                  normalises it into an InboundEvent
  ↓  Select                                  which playbook? the poller's linear: true playbook, then
                                              /playbook, then the channel, then for a Linear agent
                                              session the linear: true playbook
  ↓  UpsertSession                            by source key — one thread, one session, one playbook;
                                              a Linear session runs a /playbook for that turn alone
  ↓  React "working"                          before any work starts. Linear moves an assigned or
                                              delegated issue to started
  ↓  post "👀 working…"                       a polled issue's working comment, or a thought in an
                                              agent session. Slack skips it: its agent session (or ⏳) is the ack
  ↓  FetchTranscript                          the thread so far
  ↓  brief                                    base64 JSON on PODIUM_AGENT_TURN, capped at 96 KiB
  ↓  CreateTask                               image + brief + the playbook's secrets + the model key
  ↓  StreamTaskEvents                         relay every `message` event, exactly once; a Linear
                                              agent session is also shown the turn's tool calls
  ↓  GetTask                                  the terminal status decides what is said last
  ↓  FinishTurn  +  React "done" or "failed"
```

Everything below the brief is the same code in both cases: one function builds every brief there
is, and the relay, the accounting and the bookkeeping do not know which transport they are on.
What differs is the job the turn was given — see `internal/agent/conductor/job.go`.

A conductor with no host runtime configured (`PODIUM_AGENT_HOST_RUNTIME` unset) has nothing to
answer a conversation *with*, so a chat message there is refused rather than turned into a
container task. A Linear @mention there is not refused: it runs the `linear: true` playbook as a
task, as it did before the assistant could answer one, and so does a delegated issue. With a
host runtime, a task is only created when the assistant delegates, for a Linear issue delegated
to Podium that a playbook's Linear rules claim, or for a `/playbook` a person names in a Linear
session.

**One turn per session at a time.** A message that arrives while a turn is running is not lost
and does not start a second task: it is in the thread, so it is in the next turn's transcript,
and the next turn starts from it as soon as the running one ends. An **interactive** playbook
is the exception: a `question` message parks the turn, and the next human message is injected
into the same container instead of queued. Waiting still counts against the playbook timeout,
and one ask waits at most ten minutes.

**Progress.** The placeholder is exactly `👀 working…`. Each `progress` message the runtime emits
replaces it by an edit, prefixed `⏳ `, at most one edit every two seconds — the newest text wins,
and a held edit is flushed when the answer arrives. After a restart the placeholder's message id
is gone, so a resumed turn posts progress as new messages instead of editing.

**The answer.** A `final` message is posted as a new message, verbatim. The runtime splits an
answer over 32 KiB into several consecutive `final` messages; they are posted in order. Text over
Slack's own 4000-character limit is split again, at the last newline that fits. A GitHub review
is the exception: each final submits a pull-request review of its own, so earlier rounds stay.

**Attachments.** A file is attached only when the answer asks for it on a line of its own,
`attach: <file name>`, which the agent is told to write only when the person asked for the file
or its playbook says to. The runtime takes those lines out of the text before it is posted;
naming a file in a sentence attaches nothing. A `final`'s `attachments` are artifact *names*. They are resolved once the task
is terminal, because an artifact named in a message may still have been uploading when the
message arrived. A name that matches nothing gets one line in the thread; anything over
**25 MB** is not relayed and the thread says where to find it instead.

**Accounting.** `turns.num_turns`/`turns.cost_usd` and `delegations.num_turns`/`cost_usd` come
from the runtime's own summary, which
leaves the container by **two** routes carrying the same document: an `accounting` message, emitted
after the final, and the `turn.json` artifact. The message is what the conductor reads; the
artifact is the fallback, and only fetched when no message arrived. Two routes because the object
store is optional (`PODIUM_S3_*` unset disables artifacts) while the accounting is not — with only
the artifact, a host with no store recorded a successful turn with both columns null and said
nothing about it. The message is emitted *after* the final so that a conductor resuming a turn
across a restart, which follows from the last seq it relayed, is sent it again; its seq is
deliberately not claimed in the `relayed` ledger, because accounting is never said out loud. A turn
that succeeds having reported neither is logged at `Warn` with the task id and counted in
`podium_agent_turns_without_accounting_total`.

### Reading the bill

`GetUsage` is what the **Usage** screen asks. It takes a range and the caller's own UTC offset in
minutes, and answers with one row per day — cost, rows, model turns, and how many of that day's
rows reported no cost at all — plus a capped, newest-first page of individual costs keyed by the
task each ran as. The day rows always cover the whole range whatever the cap is, which is why the
screen's totals are summed from *those* and never from the page: a busy range would otherwise
under-report its own bill.

**A "row" is a turn OR a delegated task, and it has to be both.** A turn is what a Slack mention
or a Linear ticket costs. A conversation's cost is almost entirely its *delegations*: the
assistant answers on the host for a fraction of a cent and the container does the expensive work.
All three usage queries therefore read `turns` union `delegations`. Until they did, the screen
showed the relay's pennies as the whole bill — and worse, the conductor received each delegated
task's accounting message and dropped it at `Debug` level, which is off, so the money was not
merely unattributed, it was gone.

The **playbook** on a cost row comes from different places for the two, on purpose: a turn's from
its session, because a thread runs one playbook; a delegated task's from the delegation, because
the session it belongs to is a conversation and runs none. That is what makes the breakdown read
`assistant` for what the host answered and the playbook's name for what the container did.

The screen picks the range: today, the last 2, 7, 30 or 90 days, this month, last month, or two
dates of the operator's own. Every range is a whole number of local days, and a trailing range
ends at the end of today, so today's spend is in it.

`compare_from` reaches further back for the **day rows and nothing else**, so one call draws the
range's trend and also totals the window before it for the "vs" figure. Widening `from` instead
would fold that window into the backend grouping and the totals, and report a week's spend as a
fortnight's.

**What each turn ran on** — `turns.agent`, `turns.model`, `turns.effort` and `turns.provider` —
is written when the turn starts, from the same `profile.Resolve(playbook, override)` the brief
and the task spec are built from, so all three agree by construction. It is never read back off
the playbook: the chat's picker overrides the model for a single turn, and editing a playbook
would otherwise relabel every turn that ever ran under it. `GetUsage` groups on those four and
returns `backends`, most expensive first. Turns from before this was recorded have all four
empty and group as one unrecorded bucket — their cost is real, only the attribution is missing.

The offset exists because a day is the operator's, not the server's. A turn at 22:00 in New York
belongs to that evening, and bucketing in UTC would file it under the next morning.

**One view, every unit of spend.** Since 0056 every usage query reads the `usage_rows` view:
each turn that ran a model, each delegated task, and each call the conductor makes for itself
(`housekeeping_spend`, today a conversation's rolling summary, which until then no row recorded).
A turn that ran no model — the one an automatic review or a `/playbook` run records only so its
delegation has something to hang off, with no backend, no task and no cost — is left out. Each
row carries its `origin`: `routine` for a routine's run (and the tasks it delegated), whichever
conversation it ran in, `housekeeping`, or the session's kind (`chat`, `slack`, `github`,
`linear`, `dev`). Every query takes the same `UsageFilter`, so a figure and the rows behind it are
one set, and `ListUsageRows` pages those rows by a `(started_at, id)` cursor.

**What paid.** Once the conductor has decided whose credential a turn or delegated task spends,
it writes `auth_kind` (`api_key` or `subscription`), `credential_owner` (the login, empty for the
company's) and `credential_account` (who the provider said signed in, or the key's hint) on the
row. Only Claude Code on the chat host spends a Claude subscription; OpenAI and xAI spend one when
the stored credential is a sign-in. A subscription row still reports a cost — the harness's
list-price figure — and the totals carry it separately as `subscription_cost_usd`, so the screen
shows billed spend and covered spend apart. Rows from before 0056 have no `auth_kind` and are
shown as unrecorded.

**Tokens.** The runtime sums each step's input, output, reasoning and cache read/write tokens
into `turn.json` and the accounting message; the chat host sums them off opencode's assistant
messages. They are stored beside the cost. A delegated task answering a follow-up reports its
running total again, which overwrites the row, so a follow-up's spend is dated by the delegation's
start, not by the follow-up.

Chat titles are part of the answer only for chats the caller may read; a private chat keeps its
spend and loses its name. The table on the screen is these rows, not the control plane's tasks: a
task no turn ran is not spend and is not listed, and a host turn with no task is.

A range wider than a year is narrowed to the most recent year rather than refused, and an offset
outside ±14h is `invalid_argument`: it can only be a bug in the caller.

### What is said when a turn does not succeed

The raw `failure_reason` is **never** posted. It goes to the conductor's log at `Warn` with the
task id.

| task status | `turns.status` | posted |
|---|---|---|
| `succeeded` | `succeeded` | nothing beyond the answer |
| `failed`, exit 3 (the runtime ran out of turns) | `failed` | "I ran out of turns before finishing. Task `task_…`." |
| `failed`, `failure_reason: timeout` | `timeout` | "I hit the 15m limit for this playbook. Task `task_…`." |
| `failed`, a missing secret | `failed` | "This bot is missing a credential (`NAME`). An operator needs to set it. Task `task_…`." |
| `failed`, anything else | `failed` | "Something went wrong on my side. Task `task_…`." |
| `lost` | `lost` | "The machine running this went away. Task `task_…`. I did not retry." |
| `cancelled` | `cancelled` | "This was cancelled. Task `task_…`." |

A turn that already posted an answer and then fails — an attachment that would not upload, say —
posts the failure line as well. The human should know something was cut short.

`retry_on_node_loss` is deliberately **false** for every turn: a turn may already have posted an
answer, and running it again would say it twice. A lost node is surfaced to the human instead.

### The assistant, and delegation

A turn of a **web chat** does not run in a container at all when the conductor has a host
runtime (`PODIUM_AGENT_HOST_RUNTIME`, `PODIUM_AGENT_RUNNER_BIN`). It is the **assistant**: the
same `agent/runtime` build, with the same brief, as a child of `podium-agent`:

```
somebody types something in a chat
  ↓  brief                                    the same document, plus runs_on: host and delegation
  ↓  fork                                     node dist/main.js, in a jail, environment built from EMPTY
  ↓  <jail>/events.sock                       podium-runner dials the conductor, not a node
  ↓  chat post/edit                           progress and the answer, as they arrive
  ↓  FinishTurn                                the turn row has NO task_id
```

Why: a chat message is one exchange in a conversation, and a container per message pays an
image pull, a clone and a cold start before the first word.

What it gives up is the container, and everything else about the assistant follows from that.
It runs as the user `podium-agent` runs as, on the machine that holds the master key and the
provider credential, so `profile.yaml` gives it a prompt, a model, a step cap and (rarely) a
skill list, and the conductor gives it:

- **`webfetch` (`fetch()` inside opencode's `execute` tool), `todowrite` and nothing else.** This is the one tool list in
  Podium that no document can change. No shell, and no filesystem tools: the assistant clones
  nothing, so `read` has no legitimate target and every path it could reach belongs to somebody
  else. The first turn of a chat gets no tool to name it either: the harness's own title agent
  names the session from the first message, beside the turn's first step, and the runtime
  writes that name to `chat-title.txt` inside the turn's jail. A tool would cost the person a
  whole model step before the answer. (A chat-host turn, which runs no runtime, gets
  `title_set` instead.)

  It is not a playbook's list with things taken away. The assistant is not built from a
  playbook at all: it has no image, no repositories and no sidecars because there are none to
  have, and not because something stripped them afterwards. That distinction is the whole
  reason the two are separate types in the code.
- **A `HOME` of its own**, because the harness reads its global configuration and skills from
  under `$HOME`, and the operator's own live there. The conductor writes the turn's Agent
  Skills into it, at `$HOME/.podium/skills`, since there is no node to mount them.
- **An environment built from empty.** Inheriting the conductor's would hand a model
  `PODIUM_API_TOKEN` and the agent database URL.
- **A prompt that says so.** `runs_on: host` in the brief is what stops the runtime telling a
  model it has a disposable container, a workspace, and files that will be collected — none of
  which is true, and all of which sends it looking for things that are not there.

So the assistant can hold a conversation and nothing else. **Everything else it delegates**, and
that is what the tool list is traded for:

```
opencode                     the model asks for podium_delegate
  ↓  MCP over stdio          dist/mcp.js, a second entrypoint of the same runtime
  ↓  POST /v1/delegations   127.0.0.1:8090, the turn's own token as Authorization: Bearer
  ↓  CreateTask              an ORDINARY task: the playbook's image, tools, secrets, repos
  ↓  StreamTaskEvents        its progress and its answer go into the SAME chat
  ↓  FinishDelegation        the delegations row records how it ended
```

The rules that matter:

- **The announcement waits for the assistant to speak.** "Working on this in a `podium`
  task: …" is held, not said, and goes out on whichever comes first: the task's own first
  word, or the end of the turn that started it.

  It has to be, because the harness cannot help. `opencode --format json` reports a tool only
  once it has **completed** — every `tool_use` event carries status `completed`, and there is
  no pending one — so the runtime is still holding the text the model emitted before the call
  while the call's side effects are already in the conversation. Said synchronously inside
  the tool call, the announcement beat the assistant's own sentence by 769ms on a live chat,
  and read as a container talking about work nobody had asked for yet.

  What that buys is an order: the assistant explains, then the conversation is told what was
  started, then the task works. The second half is whichever-comes-first rather than a
  guarantee — a container that answered in under a second would still be introduced before
  the turn's final — but a container takes seconds to pull an image and a turn that delegates
  and stops ends in about one.

- **A task that fails before it starts is the turn's to report.** The control plane fails a
  task at placement — a secret that is not set — milliseconds after accepting it. So
  `Delegate` waits up to 3 s for the task to leave the queue, and one that fails in that time
  comes back as the tool's error with the reason. Nothing is announced or posted for it; the
  assistant says what went wrong. A delegation that fails later, before its task has said
  anything, drops its held announcement too.
- **The conversation owns the task, not the turn.** A turn is one exchange and a delegated task
  can run for hours. The `delegations` row survives the conductor dying, the recovery pass
  resumes every delegation still running, and the answer is posted into the chat whether or not
  the turn that asked is still there to summarise it. Deleting the chat ends the work it owns.
- **A turn's authority is its own.** The conductor mints a token per host turn, scoped to that
  turn's conversation and to the exact playbook menu its brief listed, and revokes it when the
  turn ends. It is not the operator bearer: `TurnService` is a separate service on the same
  loopback listener, and `podium-server` proxies `/podium.agent.v1.AgentService/` and nothing
  else, so nothing outside this host can reach it.
- **The menu is the allow-list, and it is the whole profile.** Every playbook is delegable,
  except on a pull request, whose menu depends on who is asking (see
  [GitHub App reviews](#github-app-reviews)). The turn picks a playbook per piece of work, and
  may pick several in one answer. A name that is not on the menu is refused rather than
  resolved.
- **A task may only read.** `podium_delegate` takes `read_only`: the task restores the
  conversation's workspace and stores nothing back (`workspace_readonly` on its spec), for
  reading the code to answer a question. It is recorded on the `delegations` row.
- **A delegated task keeps its own playbook's model.** The chat's model picker moves what
  *answers*; it does not reach into a container. "Answer me on Grok" is a statement about the
  conversation, not about how a container should do its job.
- **A delegated task cannot delegate.** Only the assistant's brief carries a `delegation` block.
- **A turn does not wait.** `podium_delegate` returns a delegation id;
  `podium_check_delegation` is polled. Nothing blocks for hours, and the human watches the
  container work in the chat rather than staring at a silent poll loop.
- **A follow-up moves the task.** `podium_inject_delegation` from a later message's turn makes
  that message the one the task answers under from then on: its steps, its answer and its
  reactions. The row's `trigger_ref` is updated, so a restart relays to the same place.
- **Slack shows one piece of work.** The conductor tells a source that implements `Handover`
  when a turn's work went to a task and when the task answered. Slack uses it so a thread
  reads question → one steps message → one answer: the turn's steps message stays open for
  the task's steps, the turn's own words about handing over and the "Working on this in a …
  task" line are not said, and the outcome — the session ending, or ✅/❌ — waits for the task's answer. The card ends "Worked for 42s · 3 steps", counting its
  condensed cards (folded ones included), not every tool call. Podium's delegation tools are
  never steps (`DescribeActivity`). The web chat keeps all of it.

A Linear issue delegated to Podium is unaffected: it keeps running as a task. Its playbook is the
one that wants a repository and a Docker daemon, and nobody is watching a cursor. A Linear
@mention is a question, and is answered this way, as a Slack thread is.

### Host turns: isolation and warm windows

The assistant runs as a child of this conductor. `PODIUM_AGENT_HOST_ISOLATION=bwrap` fences each
turn in a bubblewrap sandbox of its own, `PODIUM_AGENT_HOST_MEMORY_MAX` caps its memory, and at
most `PODIUM_AGENT_HOST_MAX_TURNS` run at once.

A host turn can stay warm (`PODIUM_AGENT_HOST_WARM`): the conductor serves the runtime an
inbox in the turn's jail, exactly as a node serves a task's, and the conversation's next message
is injected into it rather than starting another. A warm turn holds its slot, so when every slot
is taken the longest-idle warm conversation is told to stop waiting and gives its slot to one
with work (`podium_agent_host_warm_evictions_total`).

`podium_agent_turn_first_message_seconds{placement}` is how long a person waits for the first
word: `host` for the assistant, `playbook` for a playbook's task.

#### The turn surface

A running turn calls back into this conductor for three things, each authenticated by its own
credential and never the operator's bearer: `TurnService` (delegate, check, inject) and the
`pull-request` MCP server with the turn's token, and `GitCredentialService` with the task's signed
capability. A turn on the host reaches them over loopback and one on a node at
`PODIUM_AGENT_TASK_URL`. A cloud sandbox is on nobody's Docker network, so
`host.docker.internal` resolves to nothing there: it uses `PODIUM_AGENT_SANDBOX_URL`, which should
point — through a Funnel or a tunnel — at `PODIUM_AGENT_SURFACE_LISTEN`, a listener that serves
those three and a health probe and nothing else.

Turn tokens are **signed** with a key derived from the conductor's bearer, the way a git
capability is. The conductor that minted one answers it from memory; any other — a second
conductor, or this one after a restart — checks the signature and that the turn is still running.
That check is the revocation: a finished turn's token is refused everywhere at once.

### The chat host

Set `PODIUM_AGENT_CHAT_HOST` to an opencode 2 binary (`npm i -g @opencode/cli@2.7.0`) and the
assistant stops being a process per turn: every conversation is answered on one long-lived
opencode service the conductor runs on its own machine, under the same bubblewrap fence as host
turns when `PODIUM_AGENT_HOST_ISOLATION=bwrap` is set. Measured against a model that answers in
three seconds, one such service held 400 conversations answering at once in about a gigabyte,
every one finishing within 4.7 s.

- **One conversation, one location.** Each conversation gets a directory of its own whose config
  names this conductor's **model gateway** and its **tools**, each behind a token that belongs to
  that conversation alone. The service itself holds no model credential: the gateway replaces
  opencode's placeholder with the credential this conductor holds, in the provider's own header,
  and forwards only while the conversation is running a turn.
- **What the model can do.** Its tools are the assistant's — delegate, check on and inject into a
  delegation, release a preview, name the chat, read the pull request — called as JavaScript
  inside opencode's `execute` tool. The service's own config denies everything else: the shell,
  files, the network (`fetch` inside `execute`), web search, and opencode's tools for moving a
  session between conversations.
- **The conductor stays the record.** A turn's prompt is the runtime's own (rendered by
  `dist/render.js` beside `PODIUM_AGENT_HOST_RUNTIME`) and carries the transcript, so each turn is
  a fresh opencode session and a restarted chat host loses nothing. A conversation nobody has
  written to for ten minutes is summarised there, and its turns then get the summary and the
  latest eight messages instead of the whole history.
- **Whose key pays.** A person who sets their own key for the assistant's provider — a
  personal secret named `model.<provider>.api_key` (`model.anthropic.api_key`,
  `model.openai.api_key`, …), set under Settings → Models (Yours) or on the Secrets page — pays for their own conversations with it;
  everyone else is on the company's. A **shared** conversation is the company's whoever asks
  (see [Several people, one conversation](#several-people-one-conversation)).
  `podium_agent_gateway_requests_total{credential}` counts which. A playbook may not name that
  secret.
- **A message mid-turn is answered in it.** One that arrives while the assistant is answering
  goes into the same turn, and each gets its own answer; nothing waits for the turn to end.
- **Limits.** `PODIUM_AGENT_CHAT_HOST_MAX_TURNS` (512) turns at once, and
  `PODIUM_AGENT_CHAT_HOST_MAX_PER_USER` (4) for one person across their conversations; a turn
  past either waits. A location nobody has written to for half an hour is closed, and its tokens
  with it.

- **A Claude subscription.** With `PODIUM_AGENT_CHAT_HOST_CLAUDE` set to a Claude Code binary
  (2.1.248 or later), a member can sign in with their Claude Pro or Max plan under Settings →
  Models (Yours): Podium opens Claude's own sign-in page, and the member pastes back the code
  it shows (OAuth with PKCE, using Claude Code's client). The refresh token stays in the secret
  store and the conductor renews the access token, as it does for xAI and ChatGPT. That
  member's conversations then use opencode's built-in `claude-agent` provider, which runs Claude
  Code itself with Claude Code's own system prompt. Its location gives Claude Code the gateway
  as `ANTHROPIC_BASE_URL` and a placeholder bearer, and the gateway replaces that with the
  sign-in and adds the OAuth beta. A Claude sign-in is spent nowhere else: delegated tasks, host
  turns without a chat host, and opencode's own `anthropic` provider all spend the global key
  instead.

  An admin or owner can also sign one in **for everyone**, under Settings → Models (Global). It
  does not replace the global API key: it is kept beside it, as
  `podium.agent.oauth.anthropic.access_token`, because every turn but the assistant's chats still
  needs a key. A conversation whose person has no Anthropic credential of their own then runs on
  it through `claude-agent`; a person's own key or sign-in still comes first. Signing it out sends
  those chats back to the global key.

- **Global subscriptions for Grok and GPT.** An admin or owner can sign in an xAI or ChatGPT
  subscription under Settings → Models (Global) as well as paste a key. Unlike Claude's, that
  sign-in *is* the global credential: it replaces the global key, and every turn without a
  credential of its own spends it, tasks included.

opencode 2's API is young and moves between releases: the chat host is tested against 2.7.0.
Without `PODIUM_AGENT_CHAT_HOST` the assistant runs as a host turn, as below.

### More than one conductor

Conductors can share one database. Each piece of work one of them does is **leased**
(`work_leases`): a session's turns, a delegated task being followed, a turn with no task, and
polling Linear.

- A conductor serves a session only while it holds its lease. A message that lands on another
  conductor is injected into the owner's warm turn when that turn is answering the **same person
  on the same surface**, and otherwise queued (`turn_queue`) for the owner's loop to run as a
  turn of its own.
- Leases last 30 seconds unrenewed. A conductor that dies stops renewing, and every other
  conductor looks for such work about every half a minute and adopts it: a running task is
  followed from where its relay stopped, and the relayed ledger keeps anything from being said
  twice.
- One conductor polls Linear at a time; another takes over when it stops. A Linear app's
  webhooks are not leased: every conductor serves them, and a delivery is handled by the one the
  tunnel sends it to. A retried prompt that reaches a different conductor is recorded once and
  starts one turn, because the session's chat is the dedupe ([The agent app](#the-agent-app)).
- A Stop pressed in a Linear session reaches one conductor, and the turn may be running on
  another. The one that heard it announces the stop to the others (`podium_session_stop`)
  before it cancels the task, and the conductor running the turn says nothing more in the
  session for it. Every task the session's assistant delegated that is still running is
  stopped the same way, each announced by its own task id before it is cancelled, so whichever
  conductor follows it says nothing more for it either.

`PODIUM_AGENT_REPLICA_ID` is what the leases are held under. It defaults to
`<hostname>/<listen>`, which is stable across a conductor's restarts — a restarted conductor picks
its own work up at once — and different for each conductor unless two share a host and a port.

A host turn is a process on one machine: a message handed over to a conductor whose turn is on its
host is injected into it when it is warm, and otherwise waits for that turn to finish.

### Several people, one conversation

A conversation answers one thing at a time, and with multiplayer sessions ([Who is who](#who-is-who)) it may have several people in it.
What is put to Podium while it is answering is **queued** (`turn_queue`) and becomes a turn of its
own, in order, run as the person who asked it — their secrets, their MCP servers, their GitHub
account — worked out again when the turn starts. Nothing is refused for a turn being in flight.

- **A shared conversation spends the company's model key**, by default. Once a chat is multiplayer (more
  than one human has been in it), and always for a Slack thread, a Linear issue or agent session, or a pull request, every turn and every task it
  delegates runs on the company's credential, never on the asker's own
  `model.<provider>.api_key` or Claude sign-in, the owner's included. A shared conversation has one context, so it spends one
  credential: turns from different people then share the provider's prompt cache, which is
  scoped to the credential's workspace, and nobody's own key is spent by somebody else's
  question. Only the model key moves. The asker's secrets, MCP servers and GitHub account
  still apply to what they ask. Multiplayer is sticky, so this holds after a chat is
  unshared. A share alone is not a second person, so a chat shared with somebody who has not
  spoken still spends its one speaker's own key. The share dialog warns the owner before they share
  (`conductor.turnCredentialOwner`).
- **Or each turn spends the asker's own plan.** With **Model key in shared conversations** set to
  *theirs, else the organization's* ([Who a turn acts as](#who-a-turn-acts-as)), each turn of
  a shared conversation, and each task it delegates, spends the subscription of the person who
  asked it — a Claude, ChatGPT or Grok plan they signed in with — and the company's credential
  when they have none, or when there is nobody behind the turn. Still only the asker's: nobody's
  plan pays for somebody else's question, and a personal API key is never spent here, because a
  key bills per token and a plan is a flat price somebody chose to bring. A Claude plan is spent
  only where it always is, by a chat-host turn (`conductor.planOwner`). The price is the shared
  prompt cache: a turn on somebody else's plan writes its own. On the chat host each turn already
  opens a session of its own, so a conversation whose payer changes between turns rewrites its
  location's provider and goes on; nothing else is carried from turn to turn. The share dialog
  says which of the two the organization chose.
- **One person's run of messages is one turn**, as it always was: the latest is the instruction
  and the rest are in the transcript. A message from the same person on the same surface still
  goes straight into a turn that is up (a warm task, a running chat-host turn, a question waiting
  for its answer); anybody else's never does.
- **The web chat queues each message as a turn of its own.** A message put to Podium from the web
  while it is answering — or while others already wait — is queued (`turn_queue`) and is NOT
  written to the transcript yet (`InboundEvent.Held`): written then, it would be read in the
  middle of the answer it waits for. The conductor records it as its turn starts
  (`HeldRecorder`), or as it goes into a turn that is up; a held message the conductor turns away
  is recorded on the way out, so nothing anybody said is lost. Web messages are never steered into
  the turn in progress and never folded together, unlike a person's run of Slack messages. The
  queue frame carries each message's text and asker, so everybody in the chat sees one shared
  queue above the composer; a person can take their own message back (`CancelQueuedTurn` by `id`)
  or take it back into the box to edit, and anybody who may write the chat can **Interrupt &
  send** — stop the answer, and the queue goes on in order. In a multiplayer chat only a message
  that mentions Podium is queued; talk between people is recorded at once. A reply to a task's
  question is never queued.
- **A multiplayer chat answers only a mention.** A chat becomes multiplayer once more than one
  human has been in it, and stays so. Humans are the Podium people who took part and the
  people who did not link an account (a Slack or Linear user, a GitHub commenter) known by the
  name on their messages; bots are not counted, and neither is a share on its own. Slack drops
  its bots before they get here; on GitHub a comment from an App's bot user (type `Bot`, or a
  login ending in `[bot]`, such as dependabot) is recorded with `InboundEvent.AuthorBot` and
  `chat_messages.author_bot`, and is left out of the count. A machine user, which GitHub reports
  as an ordinary `User`, cannot be told from a person and counts as one. One human
  and any number of bots is not multiplayer: everything that human says is put to Podium,
  tagged or not — in a Slack thread too, where an untagged reply is answered while its speaker
  is the only human who has spoken in it (`InboundEvent.AnswerIfAlone`, `Conductor.soleHumanReply`).
  A pull request's conversation and a Linear agent session still answer only a mention. Two
  unlinked people who share a display name count as one. Chats opened before this rule keep
  the flag they had, which is sticky.
  Once a chat is multiplayer, a message has to say `@<deployment name>` (`@Podium` until an admin renames the deployment, and still after; or the
  chat's assistant's name) to start a turn, the way it would in Slack. What does not is recorded and starts nothing. The composer says which it will be.
- **Anybody who may write the chat can stop its answer** (`CancelChatTurn`), on whichever
  conductor runs it — a host turn, a task, or a chat-host turn, including one still waiting for
  room on a busy chat host, which then never starts ("Stopped before I started."). A person can
  take back their own waiting turn (`CancelQueuedTurn`).
- **A send says how far back it is.** `SendChatMessage` answers with `queued_position`: the turns
  that run before it — the one running and those queued ahead — read back from the queue once the
  conductor has placed the message, so it holds across conductors. 0 is answered now.
- **A mirrored conversation can be written from the web**, by the people taking part in it. It is
  one-way: the message and its answer stay in Podium, and nothing is posted to Slack, GitHub or
  Linear.
- **A shared chat with a personal assistant keeps its owner's assistant.** Anybody in it talks to
  that assistant under their own name and credentials; the assistant itself stays private — it is
  in nobody else's picker, and their chat list shows the chat under Podium, as shared.

### Sharing a chat

From phase 5 a chat is shared the way a document is. **Share** in the chat header opens the
dialog; the rules live in `podium_agent` (`0035_chat_sharing.sql`), so every list, stream and
write agrees.

| Role | How you get it | May |
|---|---|---|
| owner | you made the chat, or were the first Podium person in a mirrored one | everything, and the only one who changes who has access or deletes the chat for everyone |
| editor | shared with you as one, opened from an editor link, or you **spoke in it** from any surface | read, post, tag Podium, rename, retry a delivery, stop a turn, leave |
| viewer | shared with you as one, opened from a viewer link or Workspace, or a participant the 0031 backfill only guessed from a name | read, leave |

- **General access** widens a chat beyond the named grants: *Restricted* (the default),
  *Everyone in Podium* (everybody who has signed in; listed for them under **Workspace** until
  they open it), or *Anyone in Podium with the link* (signed in, with `/agent/chat/<id>?k=<token>`).
  Opening a chat either way writes the opener an access row, so it stays in their lists even
  if general access is narrowed later. **Reset link** makes a new 128-bit token: the old link
  stops letting anybody in; people who joined keep access. Narrowing to Restricted stops the
  link working at all. Only the owner is ever shown the link.
- **Sharing does not make a chat multiplayer** by itself; the second human to speak does. A share
  notifies the person in their inbox. A `@`-mention of somebody who can open the chat notifies them too.
  Both are toasted once in the web UI and shown in the bell; opening the chat marks them read.
- **Lists:** Chat and Sessions show *Shared with me* (shared by name or opened from a link,
  wherever it lives) and *Workspace* sections, who shared each one, your role, and unread
  counts — what somebody else said after your read mark, which opening the chat moves.
- **Leave** takes you out of somebody else's chat; speaking in it again rejoins you. **Delete**
  is the owner's alone (and the dev token's), and never touches the Slack thread or the PR. A web chat is removed. A
  mirrored chat is tombstoned (`0036`): it is in nobody's lists and nobody's role reaches it,
  its owner's included, but the record stays, so the thread's next message is recorded into
  it rather than opening a new copy — deleted stays deleted — and turns from the thread still
  run with their whole transcript. Only the dev token still sees it.
- **A stream follows access.** A share, unshare or change of general access is re-checked for
  every open screen; a viewer promoted to editor gets the composer, and somebody unshared is
  shown nothing more.
- **Mirrored private conversations can be shared**, with a warning in the dialog. Whether a
  Slack conversation is private is what `conversations.info` says (`is_private`, `is_im`,
  `is_mpim`), recorded on the chat (`0037`); a chat recorded before that falls back to the
  id — a DM or `G…` channel is private, a `C…` channel may be and is warned about as such. A
  Linear agent session is as private as its issue's team, which the app asks Linear about
  (`team { private }`, kept ten minutes) and records the same way; a team it could not ask
  about is warned about as possibly private.
- **Audit:** share, unshare, general-access changes, link resets, joins, leaves and deletes
  are written to podium-server's `audit_log` (`AuditService.RecordAudit`, which only the
  conductor's credential may call, and only for `chat.*` actions). An audit write that fails
  is logged; the action stands.

### Opening a chat from a turn

The assistant can open a new chat and invite people into it — "starting a triage on this
session: [click here to join](…)". Its `start_chat` tool (on the chat host's `podium` server
and the runtime's, `POST /v1/chats` on the turn surface) takes a title, the assistant's
opening message, and optionally `share_with` (Podium people by email), `access`
(`restricted`, `members` or `link`) and `role` (`editor` or `viewer`). It answers with the
link, which the assistant puts in its reply.

- **It is the asker's chat.** The owner is the person who started the turn, on whatever
  surface they spoke — exactly as if they had opened it themselves. A turn nobody in Podium
  started (a system routine's run, a ticket the Linear poller saw) cannot open one.
- **It starts from the opening and links home.** The first message is the assistant's,
  ending "_Opened for Dana from [another conversation](…)_". The backlink is the plain chat
  link, never the origin's link token, and leaves the origin's title out: the new chat may
  be shared with people who cannot see the old one. The new chat records where it came from
  (`0041`, `started_from_chat`).
- **Sharing is the Share dialog's.** Named people are notified, a shared chat is multiplayer
  once somebody else speaks in it, link access gets a fresh token (the returned link carries it), and every
  step is audited as the asker's — `chat.start`, then `chat.share` and `chat.general_access`
  with `via: assistant`. Somebody who has never signed in is refused by name, and nothing is
  opened.
- **Bounded.** A turn opens at most three chats (`started_by_turn`, counted in the database,
  so every conductor agrees) and names at most twenty people; members or link access is the
  tool for more.

### Cancelling a turn

From the CLI: `podium task cancel TASK_ID`. There is no reaction-to-cancel. The conductor sees
the task go `cancelled` and says so in the thread.

In Slack, press **Stop** beside the thread while the turn works (*Stopping a turn from Slack*,
below). In the web chat, the Stop under the answer; in Linear, the agent session's Stop.

The conductor also cancels a task **itself**, through the same call, when it gives up following
one: 90 seconds of being unable to hold the event stream. A task nobody is listening to still
holds a node slot and a privileged dind daemon, still spends money and can still finish by
opening a pull request nobody was told about — giving up on the stream gives up on the task.
The 90 seconds are counted from the disconnection, not from the last event, so a task that says
nothing while its node pulls a large image is not a task anyone gives up on.

### A task that goes quiet

A task that has started and then reports nothing for `PODIUM_AGENT_WATCHDOG_QUIET` (default
`10m`) gets a question in its conversation, on whatever surface that is:

> The `podium-dev` task has reported nothing for 12 minutes. The last thing it finished was
> `go test ./...`. Its runtime is still alive, so it is most likely inside a long step, such
> as a test run, that has not finished yet.
>
> Reply **wait** to leave it, **restart** to interrupt it and have it carry on from where it
> was, or **end** to stop it.

The watchdog never acts on its own: a question nobody answers leaves the task running to its
own timeout, as it would have anyway. A reply that is exactly one of the choices (`wait` /
`keep waiting`, `restart` / `retry`, `end` / `stop` / `cancel`) is the answer and never reaches
the task; anything else is a message like any other. If the task speaks before anyone answers,
the conversation is told it is moving again and the question lapses.

Quiet is told apart from wedged by a **heartbeat**: the runtime sends a `heartbeat` message every
minute from a timer, so it stops exactly when the runtime stops reaching its event loop. It is
never relayed, and the web UI and the CLI do not show it.

- **Quiet** — heartbeats arriving, no work reported. The harness reports a tool only once it has
  finished, so this is usually a long test run. **restart** is an inject: the runtime interrupts
  the harness and carries on in the same session, so nothing it knew is lost.
- **Wedged** — no heartbeat for three minutes. Nothing inside the task can read an inject, so
  **restart** cancels it and, for a delegated task, starts a new one with the same playbook and
  instruction (told the workspace may hold its predecessor's unfinished work). A playbook turn's
  task cannot be started again from what the conductor keeps; it is ended and the person is
  asked to send their message again.

**wait** asks again only after another full quiet interval. A task parked on a question of its
own, or one that has answered and is waiting for a follow-up, is quiet because it should be and
is never asked about. The watch is in memory: a conductor that restarts, or adopts a task from
another, starts watching it again from the events it replays.

---

## Configuration

Most of this is the environment. The GitHub App is not: it is saved under Access →
Connections, and `PODIUM_AGENT_GITHUB_APP_ID`, the key and the webhook variables are ignored.
Every variable the code still reads is in [`../deploy/.env.example`](../deploy/.env.example),
and a test fails if one is read and missing from that file.

| env | required | default | meaning |
|---|---|---|---|
| `PODIUM_AGENT_SERVER` | yes | — | the Podium API base URL |
| `PODIUM_AGENT_API_TOKEN` | with `http://` | — | the bearer this process presents to the control plane. It must differ from `PODIUM_LOCAL_TOKEN`; the server treats it as the conductor. Empty on a tailnet, where WhoIs names the caller |
| `PODIUM_AGENT_DATABASE_URL` | yes | — | the conductor's **own** database, `podium_agent` |
| `PODIUM_AGENT_LISTEN` | no | `127.0.0.1:8090` | its Connect API, health and metrics |
| `PODIUM_AGENT_TOKEN` | yes | — | the bearer `podium-server` presents on proxied `AgentService` calls |
| `PODIUM_AGENT_PROFILE_DIR` | no | `/etc/podium/agent` | `profile.yaml`, `playbooks/`, `prompts/`. In compose this is the path inside the container; bind your own tree with `PODIUM_AGENT_PROFILE_HOST` |
| `PODIUM_AGENT_SKILLS_DIR` | no | — (`/etc/podium/skills` in compose) | one directory per Agent Skill, each with a `SKILL.md`. Bind your own tree with `PODIUM_AGENT_SKILLS_HOST` |
| `PODIUM_AGENT_HOST_RUNTIME` | for the assistant | `/opt/podium-agent/dist/main.js` in the image; none for a bare binary | the built runtime's entrypoint on THIS host (`agent/runtime/dist/main.js` in a checkout). Set it, with the runner below, and every CONVERSATION — a web chat, a Slack thread, a pull request and a Linear @mention alike — is answered by the assistant in this process instead of by a playbook in a container (a Linear issue delegated to Podium still runs its playbook); set it to the EMPTY STRING and every turn is a task again. The `podium-agent` image builds `FROM` the runtime image and ships this and the runner already set, so host turns are on by default there — that is what lets a container deployment infer a playbook rather than refuse the thread. Read [`security.md`](security.md) first: the assistant has no container around it |
| `PODIUM_AGENT_HOST_MAX_TURNS` | no | 4 | how many turns this host answers at once. A host turn is a `node` process on the conductor's own machine, and with Slack threads answered here it is a channel's traffic that decides how many conversations exist. Beyond the cap a conversation waits its turn — a Slack thread shows working for longer, a web chat on its `👀 working…` — and `podium_agent_host_turns_queued_total` counts how often that happens |
| `PODIUM_AGENT_RUNNER_BIN` | with the above | `/usr/local/bin/podium-runner` in the image; none for a bare binary | `podium-runner` on this host. The assistant has no node to bind-mount one in, and it is how the runtime says anything at all. The image ships it beside the conductor |
| `PODIUM_AGENT_HOST_NODE` | no | `node` | the node binary that runs it |
| `PODIUM_AGENT_HOST_DIR` | no | the OS temp dir | where an assistant turn's own `HOME`, working directory and event socket are made |
| `PODIUM_AGENT_HOST_ISOLATION` | no | none | `bwrap` runs every host turn in a bubblewrap sandbox of its own: its own PID namespace, the system read-only, nothing of this user's home but the runtime, and its jail as the only writable directory. Set it wherever more than one person talks to this conductor. See [Host turns](#host-turns-isolation-and-warm-windows) |
| `PODIUM_AGENT_HOST_BWRAP` | no | `bwrap` on `PATH` | the bubblewrap binary |
| `PODIUM_AGENT_HOST_MEMORY_MAX` | no | none | one host turn's memory ceiling in systemd's syntax (`1G`). Each turn then runs in a transient `systemd-run --user --scope`, and a turn that balloons is killed alone |
| `PODIUM_AGENT_CHAT_HOST` | no | none | an opencode 2 binary. Set, conversations are answered on one long-lived opencode service on this machine — the chat host — instead of a runtime per turn. See [The chat host](#the-chat-host) |
| `PODIUM_AGENT_CHAT_HOST_MAX_TURNS` | no | `512` | chat-host turns running at once; a turn past it waits |
| `PODIUM_AGENT_CHAT_HOST_MAX_PER_USER` | no | `4` | one person's chat-host turns running at once, across all their conversations |
| `PODIUM_AGENT_PUBLIC_URL` | no | none | the web UI's address, for the link to the chat in a notification |
| `PODIUM_AGENT_SMTP_URL` | no | none | `smtp://user:password@host:port`. Set, a person whose delegated task ended after they left the web chat is emailed, when Slack cannot reach them. Needs `PODIUM_AGENT_SMTP_FROM` |
| `PODIUM_AGENT_SMTP_FROM` | with the above | — | the address that email comes from |
| `PODIUM_AGENT_WATCHDOG_QUIET` | no | `10m` | how long a running task may report nothing before its conversation is asked whether to wait, restart it or end it (see [A task that goes quiet](#a-task-that-goes-quiet)). `0s` turns the watchdog off |
| `PODIUM_AGENT_NOTIFY_AWAY` | no | `10m` | how long a person has said nothing in a web chat before a task ending there is sent to them — by Slack direct message while Slack is connected, else by email |
| `PODIUM_AGENT_HOST_WARM` | no | `0s` | how long a host turn stays up after it answers, for the next message of its conversation. A warm turn holds its slot while it waits and gives it up to a conversation with work |
| `PODIUM_AGENT_SANDBOX_URL` | for a provider | `PODIUM_AGENT_TASK_URL` | this conductor's turn surface as a cloud **sandbox** reaches it: where a playbook in one mints a clone token |
| `PODIUM_AGENT_SURFACE_LISTEN` | no | none | a second listener serving the turn surface and nothing else — no operator API. It is the one to expose to sandboxes |
| `PODIUM_AGENT_REPLICA_ID` | no | `<hostname>/<listen>` | this conductor's identity among the conductors on its database. Different for each, and the same across one conductor's restarts |
| `PODIUM_AGENT_SLACK_APP_TOKEN` | for Slack | — | `xapp-…`, Socket Mode. Access → Connections stores the same pair and replaces these as soon as it is saved |
| `PODIUM_AGENT_SLACK_BOT_TOKEN` | for Slack | — | `xoxb-…`. Saved with the app token above |
| `PODIUM_AGENT_LINEAR_API_KEY` | for polling Linear | — | the bot user's **personal** API key, for the poller. Empty means no poller; set and broken means the process exits at boot. Not polled while a Linear app is saved under Access → Connections |
| `PODIUM_AGENT_LINEAR_POLL_INTERVAL` | no | `30s` | how often assigned issues are asked for. Floor **10s** |
| `PODIUM_AGENT_LINEAR_URL` | no | `https://api.linear.app/graphql` | the GraphQL endpoint; a test seam and an egress hook, **not** a "which Linear" knob |
| `PODIUM_AGENT_LINEAR_TOKEN_URL` | no | `https://api.linear.app/oauth/token` | the OAuth token endpoint the Linear app saved under Access → Connections signs in through; the same kind of seam. The app itself is never set in the environment |
| `PODIUM_AGENT_TASK_URL` | with a GitHub App | `http://host.docker.internal:8090` | this conductor as a **task container** reaches it, to mint a clone token. It stays in the environment: it is how a task reaches this process, not a property of the App |
| `PODIUM_AGENT_UI_URL` | no | `PODIUM_AGENT_PUBLIC_URL`, then `PODIUM_PUBLIC_URL`, then `PODIUM_AGENT_SERVER` | the Podium web UI as a **human** reaches it. Used for the Podium task links a Linear agent session shows, and for the link a Linear comment or activity falls back to when an attachment cannot be uploaded |
| `PODIUM_ALLOWED_DOMAINS` | no | (none) | comma-separated Google Workspace domains. A Slack speaker's workspace email must be on one of them before it is matched to a Podium login. Empty skips the domain check; the email must still be a login that has signed in to Podium |
| `PODIUM_SLACK_TEAM_IDS` | no | (none) | comma-separated Slack workspace (`T…`) and Enterprise Grid org (`E…`) ids whose full members may also be matched to a Podium login, beside the bot's own workspace from `auth.test`. Guests, Slack Connect users, deactivated users and bots are refused whatever workspace they are in |
| `PODIUM_AGENT_TRANSCRIPT_BUDGET_BYTES` | no | 32768 | how much of a conversation's text a turn is handed before old chatter nobody put to Podium is condensed into one note (see [One record, one transcript](#one-record-one-transcript)) |
| `PODIUM_AGENT_TRANSCRIPT_KEEP_RECENT` | no | 20 | how many of the latest messages a turn always gets word for word, budget or not |
| `PODIUM_AGENT_ANTHROPIC_BASE_URL` | no | `https://api.anthropic.com` | where a pasted Anthropic key is validated; a test seam and an egress hook, **not** a BYOK knob |
| `PODIUM_AGENT_XAI_BASE_URL` | no | `https://api.x.ai` | where an xAI credential is validated **and** where a Grok turn's container sends the agent SDK's requests |
| `PODIUM_AGENT_XAI_OAUTH_ISSUER` | no | `https://auth.x.ai` | the OIDC issuer a subscription sign-in discovers its endpoints from |
| `PODIUM_AGENT_XAI_OAUTH_CLIENT_ID` | no | Hermes / Grok CLI (`b1a00492-073a-47ea-816f-4c329264a828`) | a public desktop OAuth client id. Set to `off` to turn the subscription tab off and leave the API key path. Public metadata, not a secret |
| `PODIUM_AGENT_XAI_OAUTH_SCOPES` | no | `openid profile email offline_access grok-cli:access api:access` | `offline_access` is what buys a refresh token; `grok-cli:access` is what xAI's own CLI asks for |
| `PODIUM_AGENT_OPENAI_BASE_URL` | no | `https://api.openai.com` | where an OpenAI API key is validated **and** where an OpenAI turn that spent a key sends the harness |
| `PODIUM_AGENT_OPENAI_CODEX_BASE_URL` | no | `https://chatgpt.com/backend-api/codex` | where a ChatGPT / Codex subscription token is validated **and** where a turn that spent one sends the harness |
| `PODIUM_AGENT_OPENAI_OAUTH_ISSUER` | no | `https://auth.openai.com` | OpenAI's auth host. Codex device-flow endpoints live under it and are not discovered |
| `PODIUM_AGENT_OPENAI_OAUTH_CLIENT_ID` | no | Hermes / Codex CLI (`app_EMoamEEZ73f0CkXaXp7hrann`) | a public desktop OAuth client id. Set to `off` to turn the subscription tab off and leave the API key path. Public metadata, not a secret |
| `PODIUM_AGENT_GOOGLE_BASE_URL` | no | `https://generativelanguage.googleapis.com` | where a Gemini API key is validated **and** where a Gemini turn sends the harness (with `/v1beta` appended) |
| `PODIUM_AGENT_MEMORY_URL` | no | — | the shared memory as **this process** reaches it. Empty turns memory off entirely |
| `PODIUM_AGENT_MEMORY_TASK_URL` | no | `http://host.docker.internal:8888` | the same service as a **task container** reaches it |
| `PODIUM_AGENT_MEMORY_SANDBOX_URL` | for memory on a provider | `PODIUM_AGENT_MEMORY_TASK_URL` | the same service as a cloud **sandbox** reaches it. It may carry a path, for Hindsight under one of its own beside the turn surface |
| `PODIUM_AGENT_MEMORY_BANK` | no | `podium` | the one bank every turn shares |
| `PODIUM_AGENT_MEMORY_API_KEY` | with the URL | — | the bearer the memory service requires. It has **no authentication** without one |
| `PODIUM_AGENT_DEV_SOURCE` | no | false | **TEST ONLY**, see below |

Two more live on **`podium-server`**, not here, and they are what lets a browser reach the
conductor at all:

| env (on `podium-server`) | required | meaning |
|---|---|---|
| `PODIUM_AGENT_URL` | for the web UI | where the conductor listens, `scheme://host:port` with no path. Unset means no conductor: the prefix is not mounted, `WhoAmI.agent_enabled` is false and the UI hides its Agent screen |
| `PODIUM_AGENT_TOKEN` | with `PODIUM_AGENT_URL` | the **same value** as above. The server refuses to start with a URL and no token |

Both Slack tokens or neither: one alone is a startup error naming the other. With no Slack tokens,
no Linear key or app and no GitHub App, no source is started and the conductor listens to nothing — it says so at
startup, which is a fine shape to run it in while you set a provider credential in the UI.
Slack can be saved under Access → Connections instead of its variables. A saved row replaces
the environment for Slack. The GitHub App is only that screen. A save, or a removal, takes
effect at once: the conductor tries the new tokens or App against Slack or GitHub, refuses
one they do not accept, and then swaps its Slack source, its review source and the App turns
mint from while turns already running carry on. A Linear app is saved only there too. Saving
one starts its webhooks and stops the poller `PODIUM_AGENT_LINEAR_API_KEY` runs, and removing
it brings the poller back.

### Its own database

`podium_agent`, on the same Postgres as the control plane's, and a different database — not a
schema in the same one. The conductor migrates it on start; two instances starting at once apply
the migration exactly once (an advisory lock).

`deploy/postgres/init.sql` creates it, but Postgres runs init scripts **only on an empty data
directory**. On an existing install:

```sh
docker compose exec -T postgres createdb -U podium podium_agent
# or, for the dev compose:
docker exec podium-dev-postgres createdb -U podium podium_agent
```

Losing this database costs turn records, not conversations: the conversations are in Slack.
Playbooks and skills are files on the conductor's host and are unaffected. The Assistant-screen
overrides (display name, model, default playbook) live in `settings` and would reset to the
file. Back it up for the turn history.

The shared memory has a third database, `podium_memory`, on the same Postgres — see *Memory*
below. Losing **that** one does lose something: it is the only copy.

### Health

`/healthz` (the process is up), `/readyz` (its database, the Podium API's `WhoAmI`, and the
shared memory's `/health` when one is configured) and `/metrics` on `PODIUM_AGENT_LISTEN`,
unauthenticated like the server's. Everything else on that listener is behind
`Authorization: Bearer $PODIUM_AGENT_TOKEN`.

A memory service that is down makes `/readyz` 503 — and turns still run and still answer
through it. That is deliberate: a bot with no memory is a worse bot, not a broken one.

Metrics: `podium_agent_turns_total{source,playbook,status}`,
`podium_agent_turn_duration_seconds{playbook}`, `podium_agent_relayed_messages_total{type}`,
`podium_agent_source_events_total{source}`, `podium_agent_follow_reconnects_total`,
`podium_agent_watchdog_questions_total{kind}` (`quiet`, `wedged`),
`podium_agent_watchdog_answers_total{choice}` (`wait`, `restart`, `end`),
`podium_agent_turns_without_accounting_total`,
`podium_agent_memory_retain_total{result}` (`ok`, `error`, `redacted`).

---

## The profile directory

One profile per conductor. [`../examples/agent`](../examples/agent) is a working one: one playbook,
on the one image Podium ships, holding no credential of its own.

```
profile.yaml
prompts/profile.md
playbooks/general.yaml
prompts/general.md
```

There are **two** profiles in this repository and they are different kinds of thing:

| | |
|---|---|
| [`../examples/agent`](../examples/agent) | the starter baked into the agent image and copied once into `.podium/agent` on `make stack-up`. One playbook, the base image, no credential, no skill, no label — it loads and runs on any node, and it is what the e2e suite runs |
| [`../profile`](../profile) | the profile Podium's **own bot** runs, with [`../skills`](../skills) beside it as its `PODIUM_AGENT_SKILLS_DIR`. It clones this repository, holds a GitHub token, asks for a privileged node and a browser, and names an Agent Skill. It is not the product default |

They were one directory until the second one grew all of that, at which point the first stopped
being an example anybody could copy safely. A first `make stack-up` or `docker compose up` gets
the starter, so the bot comes up and answers rather than failing every turn on a node flag.
Podium developers running the real bot name its two directories themselves. See
[`../profile/README.md`](../profile/README.md).

Every file is decoded with unknown keys **rejected**, the same rule `pkg/spec` follows for a task
spec: a misspelt key is a startup error naming the file, not a field that silently does nothing.

### `profile.yaml`

This file is the **assistant** — everything down to `max_turns` describes the turn that answers a
conversation. Playbooks live in `playbooks/` and are what that turn delegates to; there is no
default playbook.

```yaml
name: podium                 # required; ^[a-z][a-z0-9-]{0,31}$
display_name: Podium         # required
system_prompt: file:./prompts/profile.md   # required; inline, or file: relative to THIS file
                             # The assistant's prompt. A playbook layers its own on top of it
                             # for a task; a conversation has this one and no second prompt.
model: claude-opus-5-5       # required. What the assistant answers on, and what a playbook
                             # inherits unless it names its own
agent: claude                # optional; claude | grok. Unset means claude
effort: ""                   # optional; low | medium | high | xhigh | max.
                             # Unset means the model's own default
skills: []                   # optional; the Agent Skills the ASSISTANT may use, by name.
                             # Unset means none. An owner or admin can set this on Assistant.
mcp_servers: []              # optional; MCP servers the ASSISTANT may use directly, by name,
                             # out of the registry — so editing a ticket needs no task.
                             # Unset means none, and it delegates instead.
max_turns: 0                 # optional; the assistant's step cap. UNSET MEANS NO CAP, which
                             # is the opposite of a playbook's.
timeout: 15m                 # optional; the wall clock on one assistant turn. Unset is 15m
                             # and there is no "off".
# default_playbook is unused. A Slack mention with no /playbook and no channel claim is
# refused; a polled Linear ticket runs the playbook marked linear: true. Register playbooks for
# the assistant to delegate to.
```

An owner or an admin sets every one of these on Assistant. The screen stores the whole
assistant as a definition in the conductor's database (`settings` key `profile.assistants`):
a list of definitions and which one is active. Today the screen edits the active one. A later
release can add another definition to that same list. `profile.yaml` is the install seed. It
applies until somebody saves, and after that the saved definition is the assistant. A member
does not see the page. The name labels new sessions. Sessions already recorded keep the name
they were given.

**`max_turns` unset means no cap, and that is not the playbook rule.** A playbook always has
one (50 by default) because a task runs unattended on a node. The assistant answers a
conversation and delegates, so the thing worth bounding is the container it starts — and a cap
firing mid-answer posted "I ran out of turns" about a turn that had not failed, while the task
it had started went on working. Set a number here if you want a ceiling.

**`timeout` is the bound that is always on.** A step cap kills a turn that is working; a wall
clock only fires on one that is stuck, which is why this one has no "off" and the step cap
does. Unset is fifteen minutes — generous by two orders of magnitude, because a turn that
answers or delegates takes seconds. When it fires the runtime gets the same SIGTERM and the
same thirty-second grace a cancelled turn gets, so it still says whatever it managed; the turn
is recorded **failed** rather than cancelled, because nobody asked for it to end, and the
conversation is told the limit it hit. A task it had already delegated keeps running and
answers on its own.

Between the two, an assistant turn always has an automatic stop. It has no container and no
node behind it, so without this the only stop was a human noticing.

There is **no `chat_default_playbook`**, and there is nothing to replace it with: a conversation
is answered by the assistant and runs no playbook. A profile directory still laid out for the
pre-rename world is refused at startup with a message saying so.

### `playbooks/<name>.yaml`

The file name is the playbook name and must match `^[a-z][a-z0-9-]{0,31}$`.

Podium ships the base image `podium-agent-runtime`, and `-dev` beside it for turns that build
Podium itself. A playbook needing any other tools names an image **you** built `FROM` the base —
see *Extending the runtime image* below.

**`image` is optional, and leaving it out is usually right.** A playbook that names none runs
in `ghcr.io/podium-ade/podium-agent-runtime` at *the conductor's own version*, so the two are a
matched pair by construction: a v0.1.0 conductor runs a v0.1.0 runtime, and upgrading one
upgrades the other. Nothing in the tree names a tag that a release has to remember to edit,
which is why no playbook Podium ships has an `image:` line except the one that needs `-dev`.

An unstamped build — anything not from a `v*` tag, including `make build`, which stamps `git
describe` — falls back to the local `podium-agent-runtime:dev` that `make agent-runtime`
produces. A node runs tasks on its own engine, so that local tag is visible to a task with no
registry involved.

Name one to override it, and a production deployment reasonably does: a pinned **digest** is
the only immutable reference, and your own image is how a playbook gets tools the base lacks.

```yaml
image: ghcr.io/podium-ade/podium-agent-runtime:0.1.0   # optional — see below
system_prompt: file:../prompts/general.md                    # required
allowed_tools: [read, grep, glob, webfetch, bash]            # required, non-empty
max_turns: 50                                                # default 50
timeout: 30m                                                 # default 30m
model: ""                                                    # default: the profile's
agent: ""                                                    # default: the profile's
effort: ""                                                   # default: the profile's
labels: []                                                   # node labels, verbatim into the spec
priority: 0                                                  # queue priority; higher is claimed first
resources: {cpu: 2, memory_mb: 4096}                         # verbatim into the spec
secrets:                                                     # verbatim into the spec
  - {name: podium.agent.github_token, target: env, key: GITHUB_TOKEN}
repos: []                                                    # [{name, url, default_branch}] → brief.repos
slack_channels: []                                           # DEPRECATED, and ignored where the assistant answers Slack
linear: false                                                # the playbook a ticket the Linear poller finds runs
linear_teams: []                                             # [ENG] team keys whose delegated issues this playbook runs
linear_labels: []                                            # [bug] labels whose delegated issues this playbook runs
github: false                                                # this is the default playbook pull-request reviews run
github_repos: []                                             # [owner/name] whose pull requests this playbook reviews instead
github_requires: ""                                          # offered on a pull request to commenters with this role or more
interactive: false                                           # ask a question and wait in the same container
docker: false                                                # attach a Docker daemon beside the turn
browser: false                                               # attach a headless Chrome beside the turn
expose: null                                                 # keep the turn up afterwards as a preview
runs_on: ""                                                  # default: Compute → Backend; or nodes, boat, modal
sandbox: {}                                                  # per-provider overrides; see below
skills: []                                                   # Agent Skills this playbook may use
mcp_servers: []                                              # MCP servers this playbook may use
env: {}                                                      # plain env, verbatim into the spec
```

**`allowed_tools` are the harness's own tool names**, lower case: `read`, `write`, `edit`,
`shell`, `grep`, `glob`, `webfetch`, `websearch`, `subagent`, `todowrite`. opencode 1's names
still load and mean the tool each became: `bash` is `shell`, `task` is `subagent`, `list` is
`glob`, `patch` is `edit` and `todoread` is `todowrite`. A name that is neither is refused when
the playbook is loaded or saved, with the list in the message. That is deliberate rather than forgiving: these used to be the Claude Agent SDK's names
(`Read`, `Grep`, `Bash`), and case-folding them would have worked for the ones that happen to
match while silently dropping the ones that do not — a playbook running without a tool it asked
for, discovered from its behaviour. A subagent gets the same tools as the turn that started it:
`subagent` without `shell` is a subagent without a shell. **A profile carrying the old names will not load until they
are lower-cased.**

`secrets`, `resources`, `env` and `labels` are validated by exactly the code that validates a
task spec, because that is where they end up. Two rules of the conductor's own:

- **No model credential may appear in `secrets:`.** `podium.agent.anthropic_api_key`,
  `podium.agent.xai_api_key`, `podium.agent.xai_refresh_token`, `podium.agent.openai_api_key`,
  `podium.agent.openai_refresh_token` and `podium.agent.google_api_key` are all refused. The conductor decides what
  credential a turn gets, from the agent the playbook runs on — see *Which agent, which model,
  how hard it thinks*.
- **`env:` may not set `PODIUM_AGENT_TURN`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`,
  `OPENAI_API_KEY`, `GOOGLE_API_KEY` or anything starting `PODIUM_MCP_`.** The first is the
  brief, the next four come from the secrets, and the last is where an MCP server's token
  travels.
- **No MCP server token may appear in `secrets:` or `user_secrets:`.** Anything starting
  `podium.agent.mcp.`, and a personal credential named `mcp.<server>_token`, is refused.
  `mcp_servers` is what grants a server to a playbook, and naming its secret directly
  would be a turn holding the credential of a server it was never granted.
- **At most one playbook may set `linear: true`.** Two is a start-up error: a polled ticket names
  no playbook, so there would be nothing to choose between them with. Zero is fine — most bots
  take no tickets — until a Linear key is set, and then the conductor refuses to start. The Linear
  agent app does not need one: it routes a delegation by `linear_teams` and `linear_labels`, and
  otherwise to the assistant.
- **`linear_teams` and `linear_labels` may not hold an empty entry.** Unlike `slack_channels`,
  two playbooks may name the same team or label: an issue several playbooks claim goes to the
  assistant, which chooses ([The agent app](#the-agent-app)).
- **At most one playbook may set `github: true`.** That playbook reviews every repository no
  playbook names in `github_repos`. Two is a start-up error. Zero is fine while every reviewed
  repository is named; a pull request in a repository nobody reviews is refused.
- **A repository is in at most one playbook's `github_repos`.** Entries are `owner/name`
  (an `https://github.com/` prefix and `.git` suffix are dropped), compared without case. Two
  playbooks naming one repository is a start-up error.
- **`github_requires` is `read`, `triage`, `write`, `maintain` or `admin`**, and no review
  playbook may set it: a review playbook is always offered on the pull requests it reviews. A
  playbook that sets it names the same first repository as a review playbook, because both work
  in the pull request's one workspace, and it is offered on that review playbook's pull requests.
- **`env:` may not set `DOCKER_HOST` when `docker: true`.** The conductor points it at the daemon
  it attached. A playbook without the flag may set it freely: nothing is attached to collide with.

#### `priority`

Where a turn of this playbook goes in Podium's queue. The scheduler claims higher first and
breaks ties by age, so `priority` only matters when the fleet is full — which is exactly when
it matters. It is the **only** thing that sets a turn's priority: the conductor has none of
its own and asks for whatever the playbook says.

Zero is the default and negative is allowed, which is the useful direction. A playbook that
grinds for two hours with nobody watching should wait behind a mention somebody is sitting in
front of:

```yaml
# playbooks/dogfood.yaml — hours of work, no audience
priority: -5
```

The range is `-1000` to `1000`; a playbook outside it is refused when it is loaded or saved.
That is a guard against a typo rather than a scale with meaning — the queue is sorted, so only
the order of these numbers does anything.

It is a sort key and **not** a budget. It changes what runs next; it changes nothing about what
a turn is given, how long it may take, or which node it lands on — `labels` and `resources` are
what decide those, and a high priority does not conjure a slot that does not exist.

#### `docker: true`

The turn gets a real Docker daemon of its own. The conductor attaches a `dind` sidecar —
privileged, sharing the task's `/workspace`, TLS off, pinned by digest — and sets
`DOCKER_HOST=tcp://dind:2375`. The agent then runs plain `docker`, `docker compose` or a
testcontainers suite with nothing further to configure. It is what makes a dev stack, and Podium's
own container tests, possible inside a task.

The daemon is a **sibling, not the node's own**: it is a fresh engine on the task's private
network, it shares no images with the node, and teardown removes it and its whole image store with
the task. Nothing the turn builds or runs outlives the turn.

Two things an operator has to know:

- **It only runs on a node started with `--allow-privileged-sidecars`**, which is off by default.
  A privileged container is root on that node's kernel — see
  [`security.md`](security.md#a-privileged-sidecar--a-docker-daemon-beside-the-task).
- **Podium places on labels alone.** It does not know which nodes allow privilege, so a playbook with
  `docker: true` must carry a label the operator also put on those nodes (the example uses
  `privileged`). A turn that lands on a node without the flag fails at provisioning with a message
  naming the flag — it does not hang, and it is not retried.

The daemon is not free: it pulls its own images every turn, because its store starts empty. Budget
memory for it (the example playbook asks for 8 GB) and expect a cold pull on the first `docker run`.

#### `browser: true`

The turn gets a headless Chrome of its own and the tools to drive it: navigate, click, fill,
resize, screenshot, and read the console and network the page produced. The conductor attaches a
`chrome` sidecar — `chromedp/headless-shell`, pinned by digest, ready when it answers on 9222 —
and the runtime points an MCP server at it, so the tools appear as `browser*` in the harness.
A playbook without the flag gets neither the sidecar nor the tools.

**The browser is a container, not something in the image.** That is what makes it isolated: its
own filesystem, its own profile, its own network namespace, discarded with the task. A page the
agent visits cannot read the workspace, the GitHub token or the model credential — they are in a
different container. It also means the agent image carries no Chromium; what it carries is the
small MCP client that attaches to the sidecar over CDP.

Unlike `docker: true` this asks nothing of the node — an ordinary unprivileged container — so it
needs no label and runs anywhere.

Two things a playbook using it has to know:

- **The browser starts with no tab.** `new_page` first, then navigate. `take_snapshot` — the
  accessibility tree — is how you find something to click, and it is much cheaper than a
  screenshot.
- **Serve on `0.0.0.0`, and address your own container as `task`.** A server the turn starts on
  loopback is reachable by nothing else; the browser is somewhere else. `http://task:8080` is
  what it should be told to open.

#### `desktop: true`

The turn runs on a desktop a person shares with it: a virtual display, XFCE, and one Chromium
that the turn's `browser*` tools drive — the one the person watches, in the chat's desktop
panel, and can take the mouse and keyboard of. The stream is [voxl](https://github.com/tembo/voxl),
H.264 over one WebSocket, through podium-server ([networking.md](networking.md#desktops)).
Beside it, in a tab of the same panel, is a terminal in the turn's workspace.

```yaml
desktop: true
timeout: 2h                  # the wait between messages counts against it
resources: { cpu: 4, memory_mb: 8192 }
```

What the flag does:

- **The command runs under `podium-desktop`**, in the desktop image: it starts the display,
  the desktop, the browser, the stream and the terminal, waits until all of them answer, and runs the runtime in its place. A desktop that cannot come up fails the turn at
  the start with the log that says why. The desktop lives exactly as long as the turn's
  command.
- **The image.** With no `image:`, the turn runs `podium-agent-runtime-desktop:dev`, which
  `make agent-runtime && make agent-runtime-desktop` builds on the node. Nobody publishes it:
  as built it carries voxl, which links x264 and is GPL-2+ (see
  `agent/runtime/desktop/THIRD_PARTY.md`). A worker elsewhere or a cloud sandbox needs an
  `image:` it can pull — on Modal, one published with `examples/modal/publish_image.py`.
  To add your own applications, build `FROM` it: [`examples/desktop`](../examples/desktop)
  is a worked one, a spreadsheet desk with LibreOffice and the prompt that drives it.
- **Port 6901 is exposed as `desktop` and port 7681 as `terminal`**, for podium-server to
  serve; the thread is never told their raw addresses. The terminal is
  [ttyd](https://github.com/tsl0922/ttyd) in front of one tmux session, started in the
  workspace: every viewer, and a reload, finds the same shell. It runs as the turn's user,
  with what the turn has — the same reach the desktop's own terminal already gives a person. Set `PODIUM_DESKTOP_URL` on podium-server, or the panel says
  desktops are off. A node publishes it on a LAN address; a tailnet preview cannot be
  streamed, because preview devices refuse the server.
- **The model is told it is on the desktop.** The brief says `desktop: true`, and the
  runtime's prompt says the desktop is already up, that a person watches it, and how to reach
  the rest of the screen (`DISPLAY=:1`, `xdotool`) and the person's terminal. The delegation
  menu says which playbook has a desktop.
- **The browser tools point at the desktop's own Chromium** (`127.0.0.1:9222`). Not with
  `browser: true`, which would add a second, headless one nobody sees. Pages get WebGL,
  rendered on the CPU.
- **The turn waits 30 minutes for the next message** (`PODIUM_WORKSPACE_WARM` still wins). A
  desktop is something a person keeps working with, and the wait counts against `timeout`, so
  give the playbook one well past it.

Mind what it costs. A desktop turn holds its slot, its CPU and its memory while it waits —
voxl encodes on the CPU, and Chromium is not small — and **the browser is in the turn's own
container**: a page it opens is one process away from the workspace and the turn's secrets,
which `browser: true` keeps in another container. Point a desktop playbook at what a person is
going to watch, not at untrusted sites.

#### `interactive:` — ask and wait in the same container

Off by default. When on, a turn of this playbook gets a `human_ask` tool: the model posts a
question into the conversation and **waits** for the next human message, in the same container,
with the same clones and sidecars. The reply is injected over the node stream; it does not
start a second turn.

Waiting still counts against the playbook's `timeout`. One ask waits at most ten minutes, then
the tool returns an error and the model can continue or stop. A playbook that did not set this
must not grow a wait: a parked container still holds a node slot.

```yaml
interactive: true
timeout: 30m
```

The web chat composer stays enabled while the turn is awaiting a reply. Slack keeps the working
reaction, and a polled Linear issue its working comment; the question is the message in the
thread. In a Linear agent session the question is an *elicitation*, and the session shows that it
is waiting for a reply.

A follow-up after the assistant has already stopped — `@podium actually change xyz` while
the delegated task is still running — is a new assistant turn. That turn can see in-flight
work of this conversation and **inject** the person's words into the running container
(`podium_inject_delegation`) instead of starting a second task. The runtime interrupts the
harness and continues the same session, workspace kept. A playbook does not have to be
`interactive` for that: inject is steering, `human_ask` is parking.

#### `expose:` — leave what the turn built running

A task spec's [`expose`](task-spec.md#expose), passed through. When the turn answers, its
containers stay up and the named ports are published for people, and the thread gets the links
and the expiry:

```yaml
docker: true
expose:
  ttl: 2h
  ports:
    web:          { port: 3000, from: dind }   # published by `docker compose` in the turn's daemon
    accounts:     { port: 5011, from: dind }
    applications: { port: 5012, from: dind }
```

`from` names the turn's own sidecars: `dind` for a `docker: true` turn, `chrome` for the browser,
nothing for the turn's container. The turn is told the addresses before it starts, as
`PODIUM_URL_<NAME>`, and should build the app against them rather than `localhost` — say so in
the playbook's prompt. The assistant's delegation menu marks such a playbook `preview`.

Mind what stays up with it: **the turn's secrets are still in its environment** for as long as
the preview is, and it keeps its node slot. Keep the ttl short, and end it sooner with
`podium task release TASK_ID` — or by telling the assistant you are done with it. Its brief
lists the conversation's previews that are still up, and `podium_release_preview` takes one
down.

#### `personal_accounts: true` — only the person's own accounts

```yaml
personal_accounts: true
```

A turn of this playbook acts only as the person who asked, with their own Linear and GitHub,
whatever [Settings → Identity](#who-a-turn-acts-as) lets stand in for them. Under the default
policy ("theirs, else the organization's") the Linear app and the GitHub App stand in for somebody
who has not connected the account; here they never do. It is the playbook's **Only the person's own
accounts** switch, under Access in the editor.

- **Linear and GitHub pushes are "theirs only" for this playbook.** A person who has not connected
  GitHub, or whose GitHub account cannot push to the playbook's repositories, is refused and told
  so; a playbook that names `linear` fails without their own Linear server, as a playbook fails on
  any MCP server it names and cannot have.
- **A turn with nobody in Podium behind it is refused**, before anything is asked for: a system
  routine's run, an automatic review, somebody outside Podium whom Settings → Identity answers as
  Podium. A delegation to the playbook is refused the same way.
- **It only narrows.** Nothing here lets a playbook use an account the policy would not: a
  playbook without it follows the policy, and the policy's "always the organization's" is not
  overruled for anybody but this playbook, which then refuses rather than writing as the App.
- **The model key is not an account.** Whose model key a turn spends stays the policy's.

Settings → Identity names the playbooks that set it, under the access settings they are the
exceptions to.

#### `runs_on:` and `sandbox:` — where a turn runs

A turn runs on this fleet's own nodes, or in a cloud sandbox of its own on a
[sandbox provider](sandboxes.md). **Compute → Backend** picks the default for every playbook;
`runs_on:` pins one playbook to `nodes` or to a provider by name. Providers are set up, keys and
caps included, on the **Sandboxes** screen, and only chosen here.

`sandbox:` changes a provider's settings for this playbook's turns. Each block applies only
when the turn runs on that provider, so a playbook can carry both and still follow the
default:

```yaml
runs_on: boat            # optional
sandbox:
  boat:  { type: large, template: ci-base, org: acme }   # machine type, snapshot, billing org
  modal: { runtime: vm, environment: staging }          # vm has Docker; the environment to use
```

Sidecars need Docker in the sandbox. boat has it; Modal has it under `runtime: vm`, set on the
provider or here, when the turn's image carries `dockerd`, which the agent runtime image does not:
see [sandboxes.md](sandboxes.md#sidecars-on-modal). `docker: true`'s daemon is
also a privileged sidecar, which only a Modal provider with **Privileged sidecars** on takes; boat
does not, so pin such a playbook to `nodes` there. Settings and the playbook editor name the
playbooks that would land somewhere their sidecars cannot run. `resources` still size the
sandbox, and boat's `type` overrides the size they would pick.

#### `skills:` — third-party Agent Skills

An **Agent Skill** is a directory holding a `SKILL.md` with YAML frontmatter: a procedure somebody
else wrote, which the model loads when a task matches its description. It is the industry shape,
and the harness discovers them natively. A **playbook** is Podium's own concept — a configured
kind of turn — and is a different thing entirely; that is why it stopped being called a skill.

It is also a different kind of field from the two above it. `docker:` and `browser:` ask for an
**environment** — a container running beside the turn. `skills:` allows **content** the model may
load into its own context. A playbook wanting an adversarial review of a pull request supplies the
environment (`browser: true`, `docker: true`, the token, the repository) and names the skill that
supplies the method. [`../profile/playbooks/podium.yaml`](../profile/playbooks/podium.yaml) is
exactly that pairing, with [`validate-pr`](../skills/validate-pr/SKILL.md) as the method.

`skills:` is a playbook's allow-list, by name:

```yaml
skills: [pr-review, release-notes]
```

**Nothing is implicit.** A playbook that names no skills gets none, and that is not the same as
"whatever the harness happens to find": the turn's config denies every skill by pattern, which
also removes the `skill` tool from the agent altogether — so the skills built into the harness
itself cannot be loaded either.

The names come out of **`PODIUM_AGENT_SKILLS_DIR` on the conductor's host**, one directory per
skill:

```
$PODIUM_AGENT_SKILLS_DIR/
  pr-review/
    SKILL.md
    reference/checklist.md
  release-notes/
    SKILL.md
```

There is no default for that variable, and it is not required: a conductor with no directory
delivers no skills. A playbook that names one then fails that turn, naming the directory it
looked in. Every other playbook keeps running.

A directory that exists and will not load is an **error**, not a missing skill. `ListSkills`
reports it with the reason attached rather than hiding it. The Skills screen lists this
directory; it does not write one.

[`../skills`](../skills) is this repository's own, and it is the **worked example** of a
skill the way `-dev` is of an image: [`validate-pr`](../skills/validate-pr/SKILL.md) is the
adversarial QA procedure the `podium` playbook runs against its own pull requests. Note what
it is made of — the mechanics of *this* environment (the browser starts with no tab, a server
must bind `0.0.0.0`, the browser reaches the turn at `http://task:<port>`), an attack list in
the order that finds bugs, and a rule for what counts as a finding. A turn rediscovering any
of that spends turns on it, which is the whole argument for writing a procedure down instead
of putting it in a prompt.

**Where they land.** Each skill is a **read-only mount** at `/podium/files/skills/<name>/` in
the task container, written by the node before the container starts. The runtime checks every
one against the brief, then points the harness at the directory and writes the permission map:

```json
{
  "skills": { "paths": ["/podium/files/skills"] },
  "permission": { "skill": { "*": "deny", "pr-review": "allow", "release-notes": "allow" } }
}
```

The wildcard is written first because the harness evaluates the **last** matching rule. `--auto`
does not undo it: that auto-approves what is not *explicitly* denied, and `*` denies explicitly.

**How the bytes get there.** The conductor resolves the playbook's names against the directory
at the start of every turn and puts each skill on the task spec as a `mounts:` entry (see
[task-spec.md](task-spec.md)): the target and a map of path to content. The node writes the
files under the task's state directory and bind-mounts each skill read-only at its target, the
same way it delivers a `target: file` secret. The brief carries only each skill's name and a
sha256 digest of its files, plus `skills_dir`, the directory they are in. Before the harness
starts, the runtime hashes what it finds there and fails the turn if a skill is missing or does
not match. A missing skill is what an older node causes, because it drops `mounts:` without
saying so.

A host turn has no node. The conductor writes the same files into the turn's own `HOME`, and
the brief's `skills_dir` is `.podium/skills`, relative to that `HOME`.

Resolving per turn rather than at start-up is deliberate: a skill you have just edited is the
one the next turn gets, with no restart, and a skill that has gone wrong fails the playbook
that names it instead of taking the conductor down.

**What a bundle may contain.** The guards are refusals, not repairs — a skill that trips one fails
the turn with a message naming what it was:

| Rule | Limit |
| --- | --- |
| Skills per playbook | 8 |
| Files per skill | 64 |
| Bytes per skill | 10 MiB |
| Path components | `[A-Za-z0-9][A-Za-z0-9._-]*`, at most 8 deep, no `..` and nothing absolute |
| File contents | UTF-8 text only |
| `SKILL.md` | required, and its frontmatter `name` must equal the directory name |
| `name` | `^[a-z0-9]+(-[a-z0-9]+)*$`, 1–64 characters |
| `description` | required, 1–1024 characters — it is all the model reads to decide whether to use the skill |

Two consequences worth stating plainly:

- **Nothing in a skill is executable, and nothing in it can be changed.** Files land mode 0444
  on a read-only mount, and a `mounts:` entry has no room for a mode bit, a symlink or a device
  node, so that whole class of archive-unpacking attack does not exist here. A skill's script
  is run through its interpreter (`bash scripts/x.sh`), which is what the harness's own prompt
  tells the model to do anyway.
- **10 MiB is a spec budget, not a kernel limit.** Skills used to travel as one environment
  variable each, and Linux caps a single environment string at 128 KiB. Mounted files have no
  such cap. What bounds them now is the task spec, which the control plane stores and sends
  to a node whole: eight skills at 10 MiB is exactly the spec's 80 MiB `mounts:` budget. It is
  still a directory of prose and small scripts, not a skill that ships a binary, a wheel or
  an image.

**Where the caps are enforced.** All of them, when the conductor reads a directory for a turn.
A skill that trips a rule fails the playbook that named it, with the number in the message.

`profiles.Load` deliberately does not check that a named skill exists, because a playbook file
has to load on a machine that has none. The turn that asks for a missing name is what fails.

Who may add a skill: whoever can write `PODIUM_AGENT_SKILLS_DIR`. There is no upload API.
Granting one to a playbook is editing that playbook's YAML, which is the same class of
decision as giving it a credential. See `docs/security.md`.

#### `mcp_servers:` — tools that are somebody else's API

An **MCP server** is a set of tools the model calls over HTTP: Linear's issues, a wiki, an
internal service somebody wrapped. Two of them are already there and are not configurable — the
shared `memory` (below) and the `browser` a `browser: true` playbook gets. `mcp_servers:` is
every other one.

It is a third kind of field again. `docker:` and `browser:` ask for an environment; `skills:`
allows content the model may load; `mcp_servers:` grants **reach** — a tool that acts on a
system outside the task, with a credential attached.

There are two halves, and the split is the whole of the security model:

- **The registry** is an operator's list of servers this conductor *can* reach: a name, a URL,
  a note, and a token. It lives in the conductor's database and it is managed on the **MCP**
  screen in the web UI. Registering a server grants nothing.
- **`mcp_servers:` on a playbook** is what decides which turns *do* reach one. It is an
  allow-list by name, exactly like `skills:`:

```yaml
mcp_servers: [linear]
```

A turn of that playbook gets the server's tools as `mcp__linear__*`, and the token stored for
it. A playbook that names none gets none — the harness is written a config with only the
servers the brief carried.

**The token never travels in the brief.** A bot server's token is the global secret
`podium.agent.mcp.<name>_token`. A person's server is their own secret `mcp.<name>_token`,
which shows on their secrets. The conductor attaches either to the task as
`PODIUM_MCP_<NAME>_TOKEN`; the brief names the variable and the harness config resolves it at
run time, so no config file on disk and no task spec ever holds the value. It is the same
split the model credentials and memory's key follow, for the same reason: a brief is an
environment variable on a task spec, readable by anything that can read the spec.

**Every server is `Authorization: Bearer <token>`.** That is what the MCP authorization
specification says, so the credential has no header to configure. A server registered with no
credential reaches its turns with no authorization header, which is what an unauthenticated
server wants.

**Anything else goes in the server's JSON config** (Advanced, on the form). It is the harness's
whole entry for the server, filled from the form when Advanced is opened, and passed through as
written — `headers`, `timeout` (milliseconds), or any other key. Its `url` and the form's URL
field are one value and must match; `type` may only be `"remote"`; and `enabled` is the form's
switch, not a key here:

```json
{
  "type": "remote",
  "url": "https://mcp.grafana.com/mcp",
  "headers": { "X-Grafana-URL": "https://<your-stack>.grafana.net" },
  "timeout": 30000
}
```

It is stored in clear and carried in the brief, so it is not for secrets: it may not set
`Authorization`, and a value may not contain `{env:}` or `{file:}`, which the harness would
expand into the turn container's own credentials.

**There are two ways to get that token into the registry** and they end in the same place —
the same secret, the same variable, the same header — so nothing downstream of the conductor
can tell them apart:

- **Paste one.** An API key or a personal access token, for a server that takes one.
- **Sign in.** For a server that speaks OAuth, which is what the MCP specification actually
  requires of a hosted one. See below.

**A name that does not resolve fails the turn.** An unregistered name and a registered-but-
disabled one both fail before the task is created, with the name in the message, for the same
reason a disabled skill does: a turn that quietly ran with fewer tools than its playbook
describes is the one outcome nobody can diagnose afterwards.

**Only remote servers can be registered.** A local MCP server is a command line, and a command
line typed into a browser form is a process running inside the turn container with that turn's
GitHub token and model credential. The two local servers a turn can get are the conductor's own
decision and stay that way.

#### Signing in to an MCP server

Linear's hosted MCP, and every other one that follows the specification, wants OAuth rather
than a pasted key. **Sign in** on the MCP screen does the whole dance, and none of it is
configuration:

```
Sign in
  ↓  GET  <server>/.well-known/oauth-protected-resource[/path]   RFC 9728: which AS guards this?
  ↓  GET  <issuer>/.well-known/oauth-authorization-server        RFC 8414: where are its endpoints?
  ↓  POST <registration_endpoint>                                RFC 7591: register THIS install's callback
  ↓  browser → <authorization_endpoint>                          + state, S256 challenge, resource
  ↓  browser ← /agent/mcp/callback?code=…&state=…                a route in the web UI
  ↓  CompleteMcpOAuth{flow_id, code, state}                      over the authenticated API
  ↓  POST <token_endpoint>                                       + PKCE verifier, resource
  ↓  the access token → the same Podium secret a pasted one goes in
```

Four things about that are worth knowing, because each of them is a decision:

**The callback is a route in the web UI, not an endpoint on `podium-server`.** An OAuth redirect
is a plain browser GET carrying no bearer token, so a callback served by the control plane would
have to sit outside the identity middleware — an unauthenticated route that makes the conductor
go and fetch a credential. Landing in the SPA instead means the code reaches the conductor over
the ordinary authenticated Connect API, it works the same on the dev and tailnet transports, and
**`podium-server` needs no new route at all**.

**The browser supplies the callback URL.** It is the only party that knows the address this
control plane is actually reached at — a tailnet name, a reverse proxy, `localhost`. That is
what makes a redirect flow workable here, and it is exactly the objection the subscription
sign-in avoided by using a device code instead (see `internal/agent/api/oauth.go`): dynamic
client registration answers it, by registering whatever this install uses at sign-in time. The
conductor still holds it to a shape — http or https, no query, no fragment, and
the one path `/agent/mcp/callback`.

**The PKCE verifier never leaves the conductor**, so the authorization code passing through a
browser is not a code that browser can spend. The `state` is compared on the conductor in
constant time; the copy the browser keeps is only so it can tell one tab from another. A flow
is spent on its first completion whatever the outcome — an authorization code is single-use, so
a retry could only ever be refused.

**The refresh is the conductor's job.** An access token good for an hour would otherwise become
a turn failing an hour later. The same background pass that keeps the subscription sign-in alive
walks the registry every 5 minutes and refreshes anything inside 45 minutes of expiry, keeping a
rotated refresh token when the server issues one. A refresh that fails is logged and retried —
the stored token is left alone, because one with thirty minutes on it is more use than none.
A sign-in whose server issued **no** refresh token is shown as such, because it will need a
human again when it expires.

`scope` is the one thing an operator can narrow. Empty asks for what the server advertises,
which is the right default and not always the tightest one — a server offering a write scope is
a server whose tools can write.

Pasting a token over a sign-in clears the sign-in, and signing out removes the refresh token as
well as the access token. Either way there is one credential and one story about where it came
from.

The name matches `^[a-z][a-z0-9-]{0,31}$` and may not be `memory` or `browser`. It is what
playbooks name, what the tools are prefixed with, and what the secret is called — which is why
it cannot be changed after registration. A playbook may name at most **8**.

**What an operator should know before storing a token.** The model decides when to call these
tools, from the description the server itself advertises, and a turn of any playbook that names
the server can call any of them. Give a server the narrowest token that works — read-only where
read-only will do — and name it only in playbooks you would trust with that token. A playbook a
public Slack channel routes to is a playbook that channel can spend the token through. See
`docs/security.md`.

### Which playbook runs

**A conversation runs none.** The assistant reaches a playbook by *delegating* to it, one per
task, chosen by the turn — there is nothing for a human to select and no default to set. The
numbered rules further down are how a Linear issue, and a Slack mention on a conductor with
no host runtime, becomes a task in a container.

**A Slack thread is a conversation too.** A mention is answered by the assistant on the
conductor's own host, exactly as a web chat is, and it reaches a playbook by delegating to it.
A conductor with no host runtime refuses the mention rather than turning it into a task.

**Which playbook a Slack mention delegates to is the turn's decision, and there is no default.**
The assistant reads the message and the menu. A playbook the message names is that playbook.
Otherwise it matches the work to a playbook's summary and to what that playbook can reach
(the repository, a browser, a Docker daemon). One playbook on the menu is that playbook.

**The channel description is a preference.** It is the note on **Channels**, already briefed as
"This channel is for: …". A description that names a playbook, or that says what the channel is
for, is how the turn chooses when the message itself does not. Slack's own channel purpose is
not read: anyone who can set a purpose would then instruct the model.

**When neither the message nor the description makes one playbook clearly right, the turn
asks.** It names the playbooks and stops, and it does not delegate until the person answers.
It does not pick the first name on the menu.

So `slack_channels` is **deprecated**. Do not reach for it: say which playbook you want in the
message, or write the preference in the channel description, and let the turn delegate.

For a task — in order:

1. **A playbook the source knows** is right, which no rule below may second-guess: the
   `linear: true` playbook a ticket the **Linear poller** found runs. A ticket's text is not a
   command line, so a `/word` in its description is left alone.
2. The message starts with `/<playbook>` followed by whitespace or the end — that playbook, prefix
   stripped. An **unknown** `/name` is not an error: it is left in the text and falls through, so
   somebody typing `/shrug` does not break the bot. `/etc/hosts` is not a playbook selector either.
3. The channel is in a playbook's `slack_channels`. Two playbooks claiming one channel is a startup
   error. **Deprecated** — see above.
4. **The source's own default**: a Linear agent session on a conductor with no host runtime
   runs the `linear: true` playbook.
5. Nothing: there is no default playbook. Register one, or name it with `/playbook`.

Rule 1 is knowledge, and keeping it first is the whole of the order: the poller names the
playbook because it genuinely knows it. A Slack mention answered by the assistant does not use
this list — it infers the playbook, as above. A mention on a conductor with no host runtime starts
at rule 2, and is refused when nothing matches.

**A Linear agent session on a conductor with no host runtime** — an issue delegated to Podium,
or an @mention — starts at rule 2. With a host runtime it is a conversation, and a delegated issue
is routed by the playbooks' `linear_teams` and `linear_labels` before the assistant is asked
([The agent app](#the-agent-app)). Linear writes a delegation's opening
prompt itself ("Work on EME-5"), so a `/playbook` can only come from a person's words: a
mention's comment, or a reply in the session. Anybody whose prompt is answered at all may name
any playbook the assistant would be offered for them, which is every playbook (only a pull
request narrows the menu, by `github_requires`). An unknown name runs the `linear: true`
playbook with the words left as they are.

**An @mention the assistant answers** does not use this list either, with one exception: a
prompt that starts with `/<playbook>` naming a playbook on the assistant's menu runs that playbook
directly, as the conversation's task, without asking the assistant — there is nothing for it to
decide. The task is the conversation's like any the assistant starts: it is relayed into the
session, listed to the next turn, and stopped by a Stop. An unknown `/name` is the person's
words, and the assistant reads them as they are.

**One session, one playbook**, fixed when the thread's session is created. A later `/other` in the
same Slack thread is refused politely: start a new thread. A Linear agent session is the
exception: a `/other` there runs `other` for that turn alone, and the next prompt that names
nothing goes to the assistant, or, on a conductor with no host runtime, runs the session's own
playbook again — the `linear: true` playbook. A task that has answered and is waiting takes a follow-up only for its own playbook, and a
prompt that names a playbook is never put into a task that is already up. A conversation's
session stores no playbook at all — `sessions.playbook` is empty, and the Sessions and Usage
screens read that as *assistant*.

A `/word` typed in a **chat** is just text: nothing strips it, because there is no playbook to
select and eating the first word of somebody's question would only lose it.

Changing a playbook **file** needs the conductor to re-read the profile directory: **Reload**,
on the Playbooks screen. There is no SIGHUP reload and no restart. Re-reading does not replace
an assistant that has already been saved.

### Playbooks in the web UI

**Playbooks** in the sidebar lists every `playbooks/<name>.yaml` the conductor has loaded.
**Assistants** is where Podium is maintained and where a person adds a voice of their own.
Podium is the main agent: display name, prompt, model, skills, MCP servers, the step cap,
the wall clock, and the git persona a playbook inherits. An owner or an admin can change it.
A member can read it. The link is in the sidebar for anyone signed in while the conductor is on.

The screen edits that definition directly. It does not show `profile.yaml`, and it has no
source editor. `default_playbook` is not a control: a conversation does not run a default
playbook. A `file:` prompt in the install seed is read once, as text, the first time the
definition is saved. Editing that file afterwards does not change an assistant that has
already been saved.

A conductor that has never saved still applies the older `profile.overrides` row, when one
exists, on top of the install file. The first save writes `profile.assistants` and deletes
that row, so the two cannot both apply.

### Personal assistants

A personal assistant is a voice one person adds on top of Podium. The person sets a display
name, instructions, and an optional model. The stored name is generated from that display
name, once, and a later edit of the display name does not change it. It does not have its
own skills, MCP servers, timeout, or computer. An empty model follows Podium. A choice in
one chat still wins there. A web chat that names one still runs Podium, and those
instructions are appended after Podium's prompt for that turn only. The stored prompt is not
changed. Slack, GitHub, and Linear keep Podium. They do not address a personal assistant.

Only the person who created it can see it, change it, or open a chat with it. Everyone else
still has Podium. Podium is pinned first, and a new web chat uses it until that person picks
another. The choice is per conversation.

**Assistants** lists Podium, then the assistants that person made, then New. A personal
assistant's editor is the display name, the instructions, and the model, in the same
order as Podium. Deleting one leaves its chats readable under the display name they were
given. A new message in one of those chats is refused, and a new chat cannot select it.
Chat shows the same list above the threads and lists only the open assistant's conversations.

**How a change reaches a running conductor.** A save validates, stores the catalog, rebuilds
the profile and swaps it in atomically. The next turn uses it. A turn already in flight is
untouched. The profile directory is read at start and **only** re-read when somebody asks —
**Reload**, on the Playbooks screen, which is `ReloadProfileDir`. Re-reading picks up
playbooks and a prompt file. It does not replace a saved assistant. Re-reading a file
somebody is half way through saving on a timer would be a way to break a working bot by
touching a keyboard; a human pressing a button is the one signal that says the editing has
finished. Every conductor also re-reads the saved assistant every 15 seconds, which is what
makes a second conductor on the same database, or a row changed with `psql`, land as well.

The re-read is all-or-nothing. `profile.yaml`, every `playbooks/<name>.yaml` and every prompt a
`file:` names are loaded, the saved assistant is applied, and the result is validated by
exactly the code that runs at start-up — and only then swapped in. A directory that does not load
is refused with the error naming the file, and the conductor keeps running the profile it already
had. Nothing an operator can leave half-written on disk can stop a bot that is answering.

**What is refused.** A playbook file is validated at load:

- everything in the table above (`image`, `allowed_tools`, `max_turns`, `timeout`, `priority`, `resources`,
  `env`, `labels` and `secrets` are checked by the task-spec validator, because that is where
  they end up);
- the reserved secret names and env vars, below;
- anything that would make the profile ambiguous: two playbooks claiming one Slack channel,
  two setting `linear: true`, a default naming a playbook that is not loaded.

**What is not restricted.** A playbook may name **any registered secret**, exactly as a task spec
may. There is no allow-list and there will not be one: `CreateTask` checks only that a named
secret exists, so anyone who can reach the control plane can already mount any secret into an
image of their choosing — restricting the playbook path alone would be theatre. See
[`security.md`](security.md#5-the-conductor-and-the-bot). The UI shows secret **names** only;
there is no way to read a value back through any API in Podium.

The **image is free text you supply**. Podium ships no picker and assumes no catalogue: the only
requirement is that the image implements the turn-brief protocol, and `FROM
ghcr.io/podium-ade/podium-agent-runtime` is the easy way to get one that does. See
*Extending the runtime image*.

### Reserved secret names

The model credentials and the memory key are reserved: a playbook may not name them. The
Anthropic, xAI, OpenAI and Google keys are set in the web UI (see *Setting the provider key* below),
the conductor writes the memory key at startup out of its own environment, and a GitHub token
is set with `podium secret set`.

A playbook may name **any** registered secret under any name it likes; nothing below is an
allow-list. These are simply the names Podium's own docs and defaults use.

| name | lands as | who needs it |
|---|---|---|
| `podium.agent.anthropic_api_key` | `ANTHROPIC_API_KEY` | every turn on the `claude` backend; the conductor attaches it. Set it in the web UI, or with the CLI |
| `podium.agent.xai_api_key` | `XAI_API_KEY` | every turn on the `grok` backend; likewise. It holds an xAI API key **or** the access token of a subscription sign-in — both are bearers for the same endpoint |
| `podium.agent.xai_refresh_token` | *nothing* | reserved and **never attached to a turn**. A playbook may not name it. The refresh token of a sign-in lives in the conductor's own database, not here — see *Signing in with a subscription* |
| `podium.agent.openai_api_key` | `OPENAI_API_KEY` | every turn on the `openai` backend. It holds an OpenAI API key **or** the access token of a ChatGPT / Codex subscription sign-in. Unlike xAI those two are not bearers for the same endpoint — the conductor points the turn at api.openai.com or at ChatGPT's Codex backend from how the credential was obtained |
| `podium.agent.openai_refresh_token` | *nothing* | reserved and **never attached to a turn**, same rule as the xAI refresh token |
| `podium.agent.google_api_key` | `GOOGLE_API_KEY` | every turn on the `gemini` backend. A Gemini API key; there is no subscription sign-in for it |
| `podium.agent.github_token` | `GITHUB_TOKEN` | a playbook with `repos:` — and only the playbooks whose files name it. See *Playbooks that clone repositories* |
| `podium.agent.git_capability.<turn>` | `PODIUM_GIT_CAPABILITY` | every turn of a playbook with `repos:`, when a GitHub App is configured. Written by the conductor before the task and deleted when the turn ends; a playbook may not name one |
| `podium.agent.memory_api_key` | `PODIUM_MEMORY_API_KEY` | every turn on a host with memory; the conductor attaches it, **and writes the secret itself** from `PODIUM_AGENT_MEMORY_API_KEY` |

The model credential must **exist** before a turn on that backend can run, even a dry run: the
task spec names it and the control plane refuses a task that names a secret it does not have.
That failure reaches the thread as "This bot is missing a credential". A control plane that only
ever runs Claude playbooks needs no xAI, OpenAI or Google credential at all, and the reverse.

**Exactly one model credential goes on a turn**, and it is the one the turn's backend spends. A
Grok turn is not handed the Anthropic key and a Claude turn is not handed the xAI one: a
container gets the credential it needs and no other.

A playbook file may not name any of the model credentials, or the memory one. They are added by the
conductor: no playbook decides whether the bot can talk to a model, and no playbook can opt out of
memory — only the operator can, by leaving `PODIUM_AGENT_MEMORY_URL` empty.

---

## Which agent, which model, how hard it thinks

A turn runs on an **agent backend**, on a **model**, at an **effort**. All three are resolved by
the conductor before the task is created — the playbook's own value, then the profile's, then the
built-in default — and the resolved triple travels in the brief, so the runtime never has to.

| backend | provider | credential |
|---|---|---|
| `claude` (default) | Anthropic | `podium.agent.anthropic_api_key` |
| `grok` | xAI | `podium.agent.xai_api_key` |
| `openai` | OpenAI | `podium.agent.openai_api_key` |
| `gemini` | Google | `podium.agent.google_api_key` |

**One runtime image, and no vendor in the code path.** The harness is
[opencode](https://opencode.ai) 2 (`@opencode/cli@2.7.0`, the release the chat host is tested
against), which takes `--model provider/model` — so a backend is a flag rather than a dialect,
and adding a third provider is a catalogue entry.

A turn starts one private `opencode serve` on loopback, waits until every MCP server it was given
has connected, and only then runs `opencode run --server` against it; resumes and a warm turn's
follow-ups reuse the same server. A run that starts its own server sends the first request before
its MCP servers connect, and that request offers the model none of their tools. Every MCP server
is also written with Code Mode off, so its tools are plain `<server>_<tool>` calls, as before,
rather than JavaScript inside opencode's `execute` tool. opencode's `question` tool is denied to
every turn, and `execute` to every turn whose playbook does not grant `webfetch`: since opencode
2.7 `webfetch` is not a tool of its own but `fetch()` inside `execute`. A script there is held to
the turn's own rules, so it reaches no tool the playbook did not grant.

A host turn runs whatever `opencode` the conductor's machine has, and the global npm's comes
first on its PATH. A machine set up for opencode 1 still has `opencode-ai` there, and npm will
not install `@opencode/cli` over it, so remove it first:
`npm uninstall -g opencode-ai && npm install -g @opencode/cli@2.7.0`. Until then every host turn
answers, at once, that it found opencode 1 and needs 2.7.0, with that same command, rather than
failing with an exit code.

It was not always. The harness used to be the Claude Agent SDK, which speaks the Anthropic
Messages API and only that; pointed at xAI's Anthropic-compatible endpoint it failed on the
first request, because it sends a `system`-role entry inside `messages[]` that xAI rejects
(`400 invalid-argument: Invalid message role`). That was not a bug to fix — it was a harness
that could only ever talk to one vendor.

Every brief carries a `provider` block, because the harness cannot be run without knowing where
to send the request:

```json
"provider": { "id": "xai", "api_key_env": "XAI_API_KEY", "base_url": "https://api.x.ai" }
```

`id` is whatever the harness calls that provider; with `profile.model` it becomes
`--model xai/grok-4.7`. `base_url` is optional and overrides where that provider is reached — an
egress proxy, or a test seam — and empty means the harness's own default. `api_key_env` names a
secret and never holds one: a brief is an environment variable on a task spec, readable by
anything that can read the spec, exactly like `memory.api_key_env`.

### Effort

`effort` is `low | medium | high | xhigh | max` — it reaches the harness as `--variant` — and xAI's
`reasoning_effort` shares the first four. Unset means the model's own default, which is the
provider's choice and is usually the right one.

The levels a model accepts are a property of that model, and the conductor holds a profile to
them at load time:

- `max` is not an xAI level. The current Claude models and the GPT-6 models take it. A Grok
  model naming it fails to load rather than failing on the first turn.
- `claude-haiku-4-5` takes no effort setting. Naming one fails to load.
- The Gemini models take `low`, `medium` and `high`; Gemini 4 Neon, Gemini 4 Hydrogen and Gemini
  Helium also take `xhigh`. None takes `max`.
- `grok-4.7` and `grok-4.6` take `xhigh`. `grok-4.5` and older document it as a synonym for
  `high`, so it is not offered for them: a level that silently means a different level is worse
  than no level.
- A **playbook that switches backend and inherits the profile's effort** is checked with the model
  it will actually run on, not with the profile's — that combination is the one that would
  otherwise slip through.

A model id this build has never heard of is **not** an error anywhere. Providers ship models
faster than this binary is rebuilt, so an unknown id is passed straight through and its effort is
left unchecked. What does refuse one is the harness: opencode runs only models its own catalogue
lists, so a turn on an id the pinned opencode does not know fails before any request. Moving the
pin can also take models away — opencode 2.6 dropped Gemini 4 Argon, Gemini 3.7 Flash and Grok
Build 0.1, and they left this catalogue with it.

### The picker

`ListAgents` is the catalogue: the backends, their models, the levels each model takes, and
whether a credential for it is stored. The web UI's picker is built from it, and so is the
validation a save is held to — one list, so the two cannot drift.

<!-- screenshot: the agent/model picker open on Playbooks, Claude and Grok grouped -->

Picking a model picks its backend, because a model only runs on one. The effort strip re-renders
per model. A backend with no credential is still selectable — an operator may be setting the two
up in either order — and the picker says so rather than refusing.

---

## Setting a provider credential

A turn needs the credential its backend spends, dry run included, and the web UI is where an
operator sets it. **Compute → Models** has one row per provider. Chat picks which model a
turn uses; this page is how those models get a credential.

Open the UI and click **Models**, under **Compute** in the sidebar.

<!-- screenshot: the Models page, an Anthropic row, an xAI row, an OpenAI row and a Google row, none set -->

### Yours and Global

A signed-in person sees two tabs, the same as Secrets and MCP servers:

- **Yours** is that person's own credential for each provider: an API key or, for xAI and
  OpenAI, a subscription sign-in. Any member can set, rotate or remove their own. It is stored
  as a personal secret on their list — `model.<provider>.api_key`, plus `model.<provider>.refresh_token` for a
  sign-in — and the conductor refreshes a sign-in in the background exactly as it does any other.
- **Global** is the workspace's API key for each provider, stored as
  `podium.agent.<provider>_api_key`. **Only an admin or owner can change it, and it takes an API
  key only**: a subscription belongs to the person who signed in, so there is no global one.
  A member sees the Global tab read-only.

A turn somebody starts from Chat spends **their own credential when they set one for that
provider, and the global key otherwise**; a row on Yours that is unset says *Using the global
key*. A turn with no Podium person behind it — a ticket the Linear poller saw, an automatic
GitHub review — always spends the global key, and so does every turn of a shared conversation:
a Slack thread, a Linear issue, a pull request. The decision is made once when the turn
starts, so the secret it is handed and the endpoint its brief names (an OpenAI subscription talks to Codex,
a key to `api.openai.com`) always agree. The picker's `ListAgents` reports a backend as ready
when either credential is set, and says whose (`credential_source`).

A caller that is not a signed-in person — the local token — has no list of its own and sees
Global only, including the subscription sign-in it always had. A global sign-in stored before
this change keeps being refreshed until somebody replaces it with a key or signs it out.

Press **Connect**, paste the key, and press **Validate & save**. What happens, in order:

1. The browser calls `SetProviderKey` on `podium-server`, which proxies it to the conductor.
2. The conductor calls the provider's model list — **`GET {PODIUM_AGENT_ANTHROPIC_BASE_URL}/v1/models`**
   with the key in an `x-api-key` header and `anthropic-version: 2023-06-01`,
   **`GET {PODIUM_AGENT_XAI_BASE_URL}/v1/models`** with it as a bearer, or
   **`GET {PODIUM_AGENT_OPENAI_BASE_URL}/v1/models`** the same way, or
   **`GET {PODIUM_AGENT_GOOGLE_BASE_URL}/v1beta/models`** with it in an `x-goog-api-key` header
   (never the `?key=` query parameter, which would put the key in every error that names the
   URL). There is no token cost.
3. **Only if that succeeds** is the key stored, as that provider's Podium secret, through the
   ordinary `SecretService` — so it is encrypted at rest under the control plane's master key
   like every other secret.
4. The conductor then writes a metadata row of its own: the **last four characters**, the login
   that set it, and the time. That row is what the card shows afterwards, and it is the only
   part of the key that is ever read back.

So **"Saved" means "the provider agreed this key works"**, which is the point: an operator who sees
it has to be able to trust that turns will run. The three failures are three different
sentences on the card:

| what the card says | what happened | was anything saved |
|---|---|---|
| *Anthropic rejected this key* | the provider refused it (HTTP 400 with an `authentication_error`, or 401/403) | no |
| *Couldn't reach Anthropic to validate* | a 429, a 5xx, a timeout or a network failure | no |
| *podium-agent is not reachable* | the conductor is down; the server's proxy said so | no |

The first two also carry **what the provider itself said**, in a second line under the headline:
`Anthropic said: …` for a refusal, `Details: …` for a provider that could not be reached. That
sentence is the actionable half. "Anthropic rejected this key" is true of a key that has been
revoked and equally true of a key that is fine but needs something Podium did not send — an
identity-linked key wants an `anthropic-workspace-id` header, and **Podium supports standard
workspace API keys only**, so it sends none. Only the provider's own words tell those apart.

The text comes from Anthropic over TLS, not out of a task container, so it is not the untrusted
task output [`security.md`](security.md) is about — but the conductor still bounds it, flattens
it to one line and scrubs anything key-shaped out of it, and the browser renders it as text and
never as markup. **The key never appears in it.**

A key with an unfamiliar prefix is **not** refused — Anthropic has changed prefixes before — but
the card says `key format looks unusual; validated anyway` next to the success line.

### When a saved key stops working

A key that worked when it was saved can stop working later: it expires, it is revoked in the
provider's console, or its workspace is disabled. The conductor checks for that itself.

- **About once an hour** the background pass that renews subscriptions also makes the same
  free model-list call for each stored **global** API key. A 429, a 5xx or a network failure
  tells it nothing about the key, so nothing is recorded and the next tick tries again.
- **A turn that fails because its credential was refused asks for a check at once**, so it
  doesn't wait out the hour. The runtime recognises the provider's refusal (Anthropic's
  `invalid x-api-key`, OpenAI's `Incorrect API key`, Google's `API key not valid` and so on). It
  answers with one plain sentence instead of the provider's error. Several turns failing
  together trigger one check, not one each.
- When the provider refuses the key, the conductor records that on its metadata row:
  - The Models page shows **Key refused** and what the provider said.
  - The notification inbox raises an alert.
  - The login that saved the key is told once, by Slack DM or else email, with the same
    notifiers as *task finished* messages.
  - From then on, **a turn that would spend that key is stopped before it starts**. That covers a
    review, a Slack mention, a Linear issue, a delegated task, and an assistant turn outside the
    chat host. Instead of a sandbox that boots and then posts the provider's raw error, the
    conversation gets one sentence: *I can't run this right now: Anthropic is refusing this
    bot's API key, so nothing ran.*
- Saving a working key clears the refusal. So does a later check that finds the key working
  again.

The refusal is believed only about the key it was recorded for. A key replaced with
`podium secret set` is not refused, and the next pass checks it. Personal keys are not checked
in the background: a person's own key is theirs to look after. A turn on one still answers with
the plain sentence when it is refused.

**Remove key** deletes the secret and the metadata row. It asks for an inline confirmation
first, because every turn on that backend fails until a credential is set again. Doing it twice
is not an error.

The CLI equivalents, for a host with no browser:

```sh
podium secret set podium.agent.anthropic_api_key      # value on stdin; NO validation
podium secret set podium.agent.xai_api_key            # likewise, for Grok
podium secret set podium.agent.openai_api_key         # likewise, for OpenAI
podium secret set podium.agent.google_api_key         # likewise, for Gemini
podium secret ls                                       # names, versions and who set them
podium secret rm podium.agent.anthropic_api_key
```

`podium secret set` skips step 2 entirely, so a typo is stored happily and the first turn is
where you find out. The UI path is the one to prefer. Either way there is **no way to read a
stored secret back**, by design — see [`security.md`](security.md#secrets).

**The two paths cannot drift.** The secret is the control plane's and the metadata row is the
conductor's, so `GetSettings` asks the control plane whether the secret exists rather than
believing its own row. Which means:

| what you did | what the Settings row says |
|---|---|
| `podium secret rm podium.agent.anthropic_api_key` | **Not set** — the stale row is ignored, not shown |
| `podium secret set …` over a key the UI had saved | **Connected**, and *set outside this UI*: there is a key, and the stored hint is about the one it replaced, so it is withheld rather than shown beside a key it is not about |
| `podium secret set …` on a conductor that never saw the UI | **Connected**, *set outside this UI* |
| the control plane is unreachable | the last known state, and the conductor logs that its answer may be stale |

---

## Signing in with a subscription

xAI sells Grok on a subscription as well as on API credit, and OpenAI sells ChatGPT / Codex
the same way. The **Subscription** tab of each card signs in with one — SuperGrok or X
Premium+ on the xAI card, a ChatGPT Plus, Pro, or Codex plan on the OpenAI card. There is no
equivalent for Anthropic or Google on this control plane: their cards offer the key box only.

It is an **OAuth 2.0 device authorisation grant** (RFC 8628), and the flow is the one every
television app uses:

1. The conductor asks xAI for a code. Nothing is stored.
2. The card shows a URL and a short code. You open the URL on any device — your laptop, your
   phone — sign in to xAI there and type the code.
3. The browser polls the conductor, which polls xAI, at the interval xAI asked for.
4. The poll that comes back authorised **validates the access token against the API** and only
   then stores it, as `podium.agent.xai_api_key` or `podium.agent.openai_api_key`. From that
   point a Grok turn cannot tell a subscription from a key: both are one bearer token in one
   secret, for the same endpoint. An OpenAI turn *can* tell: a key talks to api.openai.com
   and a ChatGPT token talks to Codex, so the brief's `base_url` follows the auth kind.

<!-- screenshot: the xAI card mid-sign-in, showing the code and the verification URL -->

**Why a device code and not a redirect.** podium-server is reached at whatever address your
install happens to use — a tailnet name, a reverse proxy, `localhost` — and an
authorisation-code flow would need every one of those registered against the OAuth client before
it worked. A device code needs no redirect URI at all, and it works on a host with no browser,
which is the normal case here.

**Step 4 is not ceremony.** xAI's OAuth surface has its own allow-list, and a sign-in can
succeed while producing a token that the API refuses. Finding that out now, with xAI's own
sentence on the card, beats finding it out on the first turn — and nothing is stored when it
happens.

### Configuring it

Two environment variables, both public and neither a secret:

```sh
PODIUM_AGENT_XAI_OAUTH_ISSUER=https://auth.x.ai                        # the default
PODIUM_AGENT_XAI_OAUTH_CLIENT_ID=b1a00492-073a-47ea-816f-4c329264a828  # Hermes / Grok CLI; `off` turns the tab off
```

The endpoints are **discovered**, never hard-coded: the conductor reads
`{issuer}/.well-known/openid-configuration` and checks every endpoint it names back against the
issuer's own host before sending anything to it. A discovery answer that points the token
endpoint at another host is the one way a MITM turns a sign-in into a credential handover, and
it is refused.

`PODIUM_AGENT_XAI_OAUTH_CLIENT_ID` defaults to the same public desktop client Hermes and Grok
CLI ship (`b1a00492-073a-47ea-816f-4c329264a828`). xAI does not offer self-service registration,
so that is the client every third-party sign-in uses. The consent screen will name **xAI's CLI**,
not Podium. Set the variable to `off` to turn the subscription tab off and leave the API key path.

OpenAI's ChatGPT / Codex sign-in is the same card, a different protocol. Codex does not publish
an RFC 8628 device-authorisation endpoint, so the conductor talks to OpenAI's own device-auth
paths under `https://auth.openai.com` (the same ones Hermes ships as `CODEX_OAUTH_*`). The
client id defaults to Codex CLI's (`app_EMoamEEZ73f0CkXaXp7hrann`); the consent screen will name
**Codex**, not Podium. Set `PODIUM_AGENT_OPENAI_OAUTH_CLIENT_ID=off` to turn that tab off.

```sh
PODIUM_AGENT_OPENAI_OAUTH_ISSUER=https://auth.openai.com                        # the default
PODIUM_AGENT_OPENAI_OAUTH_CLIENT_ID=app_EMoamEEZ73f0CkXaXp7hrann                # Hermes / Codex CLI; `off` turns the tab off
```

### Staying signed in

An xAI access token lives about an hour, and a turn can run for half of one. So the conductor
refreshes in the background: every five minutes it looks for a stored token with less than
**45 minutes** left and trades the refresh token in for a new one, writing the new access token
over the secret. A refresh that fails is logged and retried on the next pass — the stored token
is left alone, because a token with thirty minutes on it is more use than none.

That needs a refresh token, which needs the `offline_access` scope
(`PODIUM_AGENT_XAI_OAUTH_SCOPES`, on by default). The card says **auto-renewing** when it has
one and **not renewable** when it does not.

Once that access token's expiry is in the past, renewal has been failing and turns on
that model fail. The **bell** at the right end of the page toolbar records it as an **alert**
and keeps it open until you sign in again. After the token is valid, the same row moves to the
history on this browser. The inbox has three looks: an alert needs a person, a standard
notice is informational, and a system error is a failure of Podium itself. Only alerts
are raised today. The Models card says **Sign-in expired** for the same fact, and
**Sign in again** opens the subscription flow.

**Where the refresh token lives.** It is a Podium secret,
`podium.agent.oauth.<provider>.refresh_token`, which the conductor alone reads back to refresh
with. No turn is handed it, it is in no brief and no log, and it is never copied into an API
response. See [`security.md`](security.md#the-conductors-credentials-are-in-the-secret-store).

**Sign out** deletes the access token *and* the refresh token, which is what actually signs you
out: leaving the refresh token would let the background pass mint a new access token for a
provider you just disconnected.
Pasting an API key over a sign-in does the same to the refresh token, for the same reason.

---

## Setting up the Slack app

The app is checked in as [`../deploy/slack-app-manifest.yaml`](../deploy/slack-app-manifest.yaml).

1. Go to <https://api.slack.com/apps> → **Create New App** → **From an app manifest**. Pick the
   workspace, paste the manifest in, create the app.
2. **Basic Information → App-Level Tokens → Generate Token and Scopes.** Name it anything, add
   the **`connections:write`** scope, generate. That is the `xapp-…` token →
   `PODIUM_AGENT_SLACK_APP_TOKEN`.
3. **Install App → Install to Workspace**, and approve the scopes. The **Bot User OAuth Token**
   on that page is the `xoxb-…` token → `PODIUM_AGENT_SLACK_BOT_TOKEN`.
4. **Socket Mode** is already on (the manifest sets it) and there is no Request URL to configure:
   the conductor dials out over a WebSocket, so nothing about Podium has to be reachable from the
   internet.
5. **Invite the bot to every channel you want it in**: `/invite @Podium`. It cannot see a channel
   it is not in, whatever its scopes say.
6. Put both tokens in **Access → Connections**, or in `.env`. A saved connection is what
   the conductor reads the next time it starts; the environment applies only when nothing
   is saved. Restart it after either change. The startup log names the sources it enabled
   and the playbooks it loaded.
7. **Reinstall the app** if you created it from an older manifest: `channels:read`,
   `groups:read` and `im:read` were added so the conductor can resolve `#support` from `C0123`
   and so **Channels** in the sidebar can list membership, and `users:read.email` was added
   because without it no Slack account can be matched to a Podium login (below) and every
   mention is refused as `not in podium`. Existing tokens keep the old scopes until you
   reinstall: add the scope under **OAuth & Permissions → Bot Token Scopes** and press
   **Reinstall to Workspace**. The bot token normally stays the same.
8. **Declare the app as an agent** for Slack's Stop button (*Stopping a turn from Slack*): on the
   app's **Agent** tab turn the agent on (the manifest's `features.agent_view`, which adds
   `assistant:write`), add **`agent_session_stopped`** under **Event Subscriptions → Subscribe to
   bot events**, and reinstall. Slack says switching an app from the older `assistant_view` to
   `agent_view` cannot be reversed, and it changes the app's own Messages tab for everybody in
   the workspace. Without it Podium works as before, with no Stop in Slack.

### Channel context

A Slack mention used to arrive with only a channel **id**. The bot did not know it was in
`#support`, and nothing told it that `#support` is for customer complaints.

**Channels** (sidebar, next to MCP) is the catalogue. Rows appear when the bot is invited to a
channel or mentioned in one. You add a description; the next turn in that channel is briefed
with it:

```
This message is in Slack channel #support.
This channel is for: customer complaints.
```

The list is a mirror, not a live call: listing a workspace's channels from Slack is slow and the
set rarely changes, so **Channels** reads the stored rows and shows when they were last
refreshed. The **Refresh** button asks Slack again and stores the result; if Slack cannot be
reached the stored rows stay and the screen says it failed. The first time a conductor has
nothing stored it fills the mirror once by itself. A channel the bot has left stays in the
mirror, because a refresh only adds and renames.

The description is operator-authored, like `profile.yaml`. Slack's own channel purpose is
**not** imported: anyone who can set a purpose would then instruct the model. On a mention,
that note is a playbook preference: the assistant follows it when the message does not name a
playbook, and asks which playbook to use when neither the message nor the note makes one
clearly right.

Mirrored threads in **Chat** keep their first-message title (so two threads in `#support` stay
two conversations) and show `#support` in the rail badge and the header. **Sessions** shows
`#support · thread_ts` once the name is known; until then it still shows the id.

`slack_channels:` on a playbook is a different, **deprecated** thing: it was routing, not
context. Do not reach for it.

Then, in a channel the bot is in:

```
@Podium what does this repo do?
```

Slack shows the app working beside the thread, with a **Stop** button. That is the
acknowledgement — there is no `👀 working…` chat message, and nothing is put on your message.
Progress, if any, arrives in one steps message; the answer is posted as a new message in the
thread, and the session goes back to idle.

A workspace whose app is not declared as an agent has no agent sessions, and there the turn's
state is a reaction on your message instead: ⏳ while it works, then ✅ or ❌. A turn whose
session Slack failed to start gets the same ⏳ for that turn alone.

Somebody who is not in Podium gets a note only they can see, where they asked: *I can only help
people who use Podium. Sign in to Podium and ask me again.* —
with the app's display name in that workspace (the name they just mentioned) in place of
"Podium" when Slack says what it is, else the deployment's name from Settings. When the web UI
has a public address (`PODIUM_AGENT_UI_URL`, `PODIUM_AGENT_PUBLIC_URL` or `PODIUM_PUBLIC_URL`)
the note ends with it; a dev install's own address is never linked. When the note cannot be
sent, 🚫 goes on their message instead.

Somebody who *is* in Podium but asks for a playbook their roles don't include is told why in
the thread — *You don't have access to the `ops` playbook. Ask an admin to add you to a role that
includes it.* — and 🚫 goes on their message. They are not told to sign in, nor which roles do
include it. Somebody with no Podium account yet whom Identity answers — most often a colleague
who hasn't signed in — asking for a playbook whose rule keeps them out, is told *The `ops` playbook
only runs for people who use Podium. Sign in to Podium and ask me again, or ask a teammate to run
it for you.* — by the deployment's name from Settings. When Podium
cannot check their access just then: *I couldn't check your access to `ops` just now, so I didn't
run it. Try again in a minute.* The same words go to a Linear session or a GitHub comment (with a
confused reaction there), and to the web chat.

### Stopping a turn from Slack

While a turn works, Slack shows its own **Stop** beside the thread. Pressing it stops that
conversation's work the way a Stop in a Linear agent session does: the turn, every task it
delegated, and the follow-ups queued behind it. The thread then says the work was cancelled, and
the control plane records `stopped from Slack by <login>` as the reason.

- **Only a Podium member can stop**, on the rule a mention passes: a confirmed full member of the
  workspace whose email is a login that has signed in to Podium (and on `PODIUM_ALLOWED_DOMAINS`
  when that is set). Anybody else's Stop is ignored and the work goes on.
- **A thread bound to a pull request** stops that pull request's work, wherever it was started.
- It is Slack's **agent session**: `agents.sessions.setStatus` keeps the thread `processing`
  while the turn works (said again every 30 minutes, since Slack lets one lapse after an hour),
  `suspended` while it waits on an answer to a question, and `active` when it is over. Slack
  moves it on by itself for none of those.
- It needs the app **declared as an agent** (`features.agent_view` and `assistant:write` in the
  manifest) and subscribed to `agent_session_stopped`. A workspace whose app is not one refuses
  the first session; the conductor logs `slack refused agent sessions` once, falls back to the
  older "is thinking…" status and to ⏳/✅/❌ on the message, and there is no Stop. If the app is an agent but not subscribed,
  it logs that Slack shows no Stop button.

### A thread is readable in the Podium UI

A Slack thread is **mirrored** into the same tables the web chat uses, so it shows up in the chat
list beside them — with the names of the people in it, which is the thing `turns` has never held:
that table records the bot's answers and a pointer back to Slack, never the questions or who
asked them.

What the copy holds is what a reader of the thread sees: the questions and the answers. The
placeholder and the `⏳` progress edits are left out, the same way the source itself treats them
as noise. Each message carries its author, the conversation is attributed to **whoever asked
first**, and the participants are everyone who has spoken.

It is **a copy that its people can also write in**. Two consequences worth being clear about:

- **What you write from Podium stays in Podium.** The people taking part in a thread may write its
  chat from the web, and mention `@Podium` there to ask it something, but nothing is posted to
  Slack: the answer to a web message is in the web chat only (see "Several people, one
  conversation").
- **The record is the transcript.** Every reply in a thread Podium is part of is recorded,
  tagged or not, with its edits and deletes, and a turn is briefed from that record (see "One
  record, one transcript"). A thread bound to a pull-request review is part of the PR's
  conversation: its replies, edits and deletes are recorded in the PR's chat, beside its
  mentions. The chat's surface chip links to the thread.

Who sees a mirrored thread depends on how they reached Podium:

- **Google Workspace** (and any other named login) sees the chats they own, took part in from
  any surface, or were shared, and the sessions behind them (see "Sharing a chat"). A thread
  nobody in Podium has spoken in is in nobody's list.
- **The dev token** — the local transport, which has no per-user identity — sees every chat and
  every session, deleted mirrored chats included. The chat list and the Sessions screen keep web
  turns and Slack turns in separate groups. That token may rename a mirrored copy nobody owns,
  and delete any chat, whoever owns it; a mirrored thread itself stays in Slack.

That is not a role. The proxy tells the conductor which of the two the caller is, and a browser
cannot widen its own view. See [`security.md`](security.md).

### What the bot listens to

- **`app_mention`** in a channel: a mention starts a thread at its own message, and the answer
  goes into that thread. A mention **inside an existing thread** is the only way a thread
  reply starts a turn.
- **A DM** is a conversation of its own, keyed the same way.
- **A reply in a thread Podium is already in**, without a mention, is *recorded* — it shows up
  in the Podium chat for that thread, labelled with who said it — and never starts a turn. A
  reply in a thread Podium is not in, and any top-level channel message that does not mention
  the bot, is not stored at all.
- **An edit or a delete** (`message_changed`, `message_deleted`) of a recorded message updates
  the Podium copy. A deleted message keeps its row and shows as deleted; an edit never starts
  a turn, even one that adds a mention.
- When a mention lands in a thread that already had replies, the replies before it are read
  once (`conversations.replies`) so Podium's record starts where the thread did.
- Everything else is ignored: anything from a bot (this one included), and every other subtype
  (`channel_join`, topic changes, pins, …).

Slack delivers a channel mention twice — once as `app_mention`, once as `message`. The
`message` copy of a mention is skipped, so the mention is the copy recorded and acted on. Every
recorded message is stored once by its `ts`: a Slack retry, or a second conductor hearing the
same event, finds it already recorded and starts nothing.

What people type arrives as Slack mrkdwn and is stored as Markdown — `*bold*`, `_italic_`,
`~strike~`, `<url|label>` links and `<#C…|channel>` references are converted, and code is left
alone — so a Slack thread reads in the web chat the way it read in Slack.

What the bot posts is the model's Markdown converted to mrkdwn (bold, links, headings); Block
Kit is out of scope.

### What answered

Every answer in a thread says, under it in Slack's small grey type, which model wrote it and
whose credential paid for it:

```
Claude Opus 5.5 · Workspace API key
```

| what the turn spent | what it says |
|---|---|
| the workspace's API key | `Workspace API key` |
| a Claude subscription an admin signed in for everyone | `Workspace Claude plan` |
| a ChatGPT or Grok subscription signed in as the global credential | `Workspace ChatGPT plan`, `Workspace Grok plan` |
| a person's own subscription | `Alvaro Ibarguen's Claude plan` |
| a person's own API key | `Alvaro Ibarguen's API key` |

A thread is a shared conversation, so it spends the workspace's credential unless **Model key in
shared conversations** is set to *theirs, else the organization's* ([Who a turn acts
as](#who-a-turn-acts-as)); then each answer is paid by the plan of whoever asked for it, and the
byline is how everybody in the thread can tell whose. A person is named as the members list has them, or
by the part of their login before the `@`. Nothing about the key itself is ever shown.

It is the conductor's `Outbound.Byline`, set on an answer (`OutFinal`) and on nothing else —
not progress, a question or a failure. It is decided when the turn starts, from the same
decision that picks the credential (`turnCredentialOwner`, and `claudeAgentTurn` for a chat-host
turn on a Claude plan), and a delegated task gets its own. An answer the outbox retries after a
restart keeps it. A turn or a delegated task picked up after a restart knows its model from its
row but not whose credential it started on, so its byline names the model alone.

Slack is the only surface that shows it. The answer's last part is posted as a section block
with the byline as a context block under it, so that part is cut to the 3,000 characters a
section holds rather than Slack's 4,000; the message's plain text is still the answer alone,
for notifications.

### Rate limits

Web API calls go through **two** limiters per conductor, because Slack's limits are per method
and the two paths are an order of magnitude apart:

- **Writes** — posting, editing, reacting, uploading — at 1/s. `chat.postMessage` is Slack's
  special-tier method at roughly one per second per channel, and it is the one the bot leans on
  hardest.
- **Reads** — `conversations.replies` and `users.info` — at 10/s, well under their tier. They
  have their own limiter so that a turn's transcript fetch and its author lookups do not queue
  behind the placeholder.

A 429's `Retry-After` is honoured once before the call fails.

**Why the read limit can be that high, and the one thing that would change it.** In May 2025
Slack cut `conversations.history` and `conversations.replies` to **1 request per minute,
returning at most 15 objects**, for apps distributed outside the Marketplace — new installs
from 29 May 2025 and everything else from 2 September 2025. **Internal customer-built apps keep
the old limits** (1,000 messages per request, 50+ requests per minute), and the app you create
from `deploy/slack-app-manifest.yaml` in your own workspace is one of those.

This is load-bearing and easy to lose by accident. A turn re-reads its whole thread through
`conversations.replies`, so under the reduced limit a long thread would page at one request a
minute and `repliesPageLimit` (200) would silently become 15. Podium ships a *manifest*, never
an installable app, precisely so that every operator creates their own internal app and nobody
is running a distributed one. **Do not turn distribution on** for the app this manifest makes.

---

## Linear

Linear reaches Podium one of two ways, and never both:

- **The agent app.** A Linear OAuth application saved under Access → Connections. Delegating an
  issue to it, or @mentioning it in a comment, opens an *agent session*, and Linear sends a
  webhook. This is the one to use.
- **The poller.** A personal API key on a bot user's seat, in `PODIUM_AGENT_LINEAR_API_KEY`. The
  conductor asks Linear every 30 seconds for issues assigned to that user.

A saved app turns the poller off even when the key is set, because the two would start every
ticket twice. Removing the app turns the poller back on. The poller runs the playbook marked
`linear: true`, as a task, for every ticket. The app does not use that flag where there is a host
runtime: an issue delegated to it runs the playbook whose `linear_teams` and `linear_labels` claim
it, and otherwise the assistant decides, and an @mention is a question the assistant answers. On a
conductor without one, both run the `linear: true` playbook ([Deploy](../README.md#deploy) says
which an install is). A `/playbook` at the start of what a
person writes in an agent session names another playbook for that turn. The two also differ in
**who may ask**: the app answers only a person signed in to Podium and runs as them ([Who is
who](#who-is-who)); the poller cannot tell who asked, so anybody who can assign the bot user a
ticket starts a turn, which runs as nobody. The poller is the weaker mode; its one advantage is that nothing has to reach the
conductor from outside.

### The agent app

**Setting it up.** In Linear, open Settings → API → OAuth applications → New, turn on *Client
credentials*, and turn on webhooks with *Agent session events* and *Permission changes* ticked
(*Inbox notifications* repeats every delegation and mention; leave it off). Tick resource types
such as *Issues* and *Comments* as well only for routines that run on Linear events ([On a Linear
event](#on-a-linear-event)); the app itself acts on none of them. The webhook URL is
the public address that reaches the listen address you will save, with the path
`/webhooks/linear`. Then under Access → Connections → Linear paste the client id, the client
secret, the webhook signing secret (`lin_wh_…`) and that listen address. Saving signs in to
Linear with the client credentials, refuses credentials Linear refuses or that belong to a person
rather than an app, and shows who the app is and in which workspace. No playbook has to set
`linear: true` for it. The listen address may be the GitHub App's: the conductor then serves
`/webhooks/github` and `/webhooks/linear` on one listener.

**One conversation per issue.** An issue is one conversation in Podium (`linear:<issue id>`), as
a pull request is (`github:owner/repo#N`), however it was started: the delegation and every
@mention on it each open an agent session in Linear, and every one of those is a turn of the
issue's one conversation — one session, one record, one chat — as is every routine run about the
issue ([In each ticket's conversation](#in-each-tickets-conversation)). Turns run one at a time,
so a second delegation or mention waits for the first, and when it runs it reads everything said
on the issue so far and sees the tasks earlier turns started, still running or finished: the
assistant decides whether it is the same work, something to add to a task already running, or new.
What a turn says still goes into the agent session that prompted it — its replies, activities,
questions and links — since Linear draws each session on its own; the turn's ref names that
session. A project is a conversation of its own too (`linear:project:<id>`), for routines.

**What starts a turn.** The app says whether an agent session was opened by a delegation or a
mention, on every prompt in it, and the conductor decides what answers:

| in Linear | with a host runtime | with none |
|---|---|---|
| an issue delegated to the app that exactly one playbook's Linear rules claim | that playbook, delegated directly as the conversation's task, with the identifier, the title and the description as the instruction, worded as the poller words an assignment; the assistant is not asked | a task of the `linear: true` playbook, with that instruction |
| any other issue delegated to the app | a turn of the assistant, on the host, told the issue was delegated to it, with the issue and its thread as context. It delegates to the playbook that fits, from the menu a mention is offered, or asks in the session what it needs to choose | the same as above |
| the app @mentioned in a comment | a turn of the assistant, on the host, with the comment, less the mention, as the question and the issue and its thread as context. It may delegate to any playbook it would be offered in a Slack thread or a chat | a task of the `linear: true` playbook, with the comment as the instruction |
| a mention that starts `/<playbook>` | that playbook, delegated directly as the conversation's task; the assistant is not asked | a task of that playbook, for that turn |
| a reply in a session, delegated or mentioned | the assistant's next turn, or the playbook a `/playbook` names. A reply to a delegated task's question is injected into that task | a task of the session's playbook, or of the one a `/playbook` names for that turn. Injected into the task instead when it asked a question, or answered and waits for more, and the reply is from the person whose turn it is and names no playbook |
| *Stop* on the session | what that agent session started is stopped: its turn — the assistant's or a task's — if one is running, every task its turns delegated that is still running, and its prompts still queued. Another session's turn and tasks on the same issue, and a routine's run there, go on. Nothing more is said for what stopped, on whichever conductor runs it, and the session closes with one “Stopped.”, or, when nothing of its own was running, says so. Anybody who can see the session may stop it, signed in to Podium or not | the same |

**Which playbook a delegated issue runs.** A playbook claims a delegated issue with two lists,
set in its file or on its page under Routing, where the team picker and the label suggestions are
read from the workspace:

```yaml
linear_teams: [ENG]          # team keys
linear_labels: [bug, crash]  # label names, compared without case
```

A playbook claims the issue when it sets either list, the issue's team is in `linear_teams` (or
the list is empty), **and** one of the issue's labels is in `linear_labels` (or the list is
empty). So `[ENG]` with `[bug]` is a bug in ENG, `[ENG]` alone is anything in ENG, and `[bug]`
alone is a bug in any team. Only playbooks the assistant would be offered there count. Exactly one
claiming it runs that playbook directly; none, or several, leave the issue to the assistant, which
picks among them or asks. Two playbooks may name one team or label for that reason, unlike
`slack_channels`. The rules route the delegation only: the session's later prompts go to the
assistant, which sees the task running and can add to it. The webhook names the team and not the
labels, so the labels are read from Linear when the delegation arrives, with a five-second limit;
a read that fails claims nothing, and the assistant decides, rather than a team-only rule
matching an issue a label rule might also have claimed.

A new session gets a thought (“Starting on this.”) at once, before the conductor has decided what
answers it, because Linear marks a session unresponsive when nothing is said within ten seconds.
Every delivery is checked first: the `Linear-Signature` HMAC with the signing secret, a
`webhookTimestamp` within a minute, the delivery id not seen in the last seven hours (Linear
retries for six), and the workspace and app user the save found. Anything else is answered 200
and logged as `linear: webhook` with its outcome, and counted in
`podium_agent_linear_webhook_deliveries_total`. A data change (an issue, a comment, … created,
updated or removed) is handed to the routines that run on it, off the request, and counted with
type `data` whatever its entity; its body is never logged. A retried prompt keeps its id, and the session's
chat records one row per prompt id, so a retry starts no second turn on whichever conductor it
reaches. The conductor that heard a session open, or a Stop, also remembers that prompt's id for
seven hours, so a retry of either is not acknowledged or answered twice there; a retry that reaches
another conductor may show “Starting on this.” once more, and starts nothing.

**Who may ask.** Every prompt — the delegation or mention that opens a session, and each reply
in it — is answered only for a person in Podium, and the turn runs as them: their personal
secrets, their MCP servers, their GitHub account. The model key is the company's, because a
Linear issue is a conversation anybody who can see it may speak in. The speaker is whoever wrote
that prompt, not whoever opened the session. The app asks Linear about them (`user(id:)`, kept
ten minutes) and offers their email only for an active, full member of its workspace — not a
guest, not an app user; the conductor keeps it only when it is a login that has signed in to
Podium, on a `PODIUM_ALLOWED_DOMAINS` domain when that is set, exactly as for Slack. Anybody else
sees “Starting on this.” replaced by an error — *I can only help people who use Podium. Sign in to
Podium and ask me again.* (ending with the web UI's public
address when one is set) —
which ends the session; nothing runs, and a delegated issue is not moved. When somebody else's
turn is still open in that session, or a task one delegated is still working, the same words are a
thought instead, so that work is not shown ended under them. *Stop* is not gated: it starts nothing, and anybody Linear shows the button to
may end work they can see.

**What it says back.** Into the session, as agent activities, never as edited comments:
progress is an ephemeral *thought* that the next one replaces, the answer a *response*, a
failure an *error*, and a question an *elicitation*. A task's answer and failure end with a line
naming the Podium task; the assistant's do not, since it has no task. Each task the assistant
delegates is heard on its own account: its announcement and progress are thoughts even after the
assistant has answered — which shows the session working again, as it is — its answer a response
naming its task, and its question an elicitation whose reply is injected into it. An answer, a question and a failure are owed through the delivery outbox
([Delivery](#delivery)), so one Linear refused is retried rather than lost. Linear writes the
prompts, questions and answers into the issue's comments itself. A turn reads the session's chat
with the issue around it ([One record, one transcript](#one-record-one-transcript)). An
attachment is uploaded to Linear and linked in a response of its own; over 50 MB, or refused, it
is a link to the task.

While the turn works, the session shows what it is doing: each tool call as an ephemeral
*action* ("Reading `internal/app.go`", "Running `make test`"), and its reasoning as a thought.
An action names the file, the command's first line or the pattern, cut short, and never a
file's contents or the rest of a tool's arguments; a tool Podium does not know is shown by its
name. They replace each other, so the session shows the latest rather than a trail, and at most
one ephemeral activity is posted every ten seconds per session, the newest winning: the app has
5,000 requests an hour for the whole workspace. A session in which something is working — the
turn, or a task the assistant delegated — and says nothing for twenty minutes, a long build,
posts “Still working.”, because Linear marks a session stale after thirty.

**Links.** A turn's Podium task is added to the session's links (`Podium task`) the first time the
turn says anything once its task exists. The assistant's turn has no task and adds none; each
task it delegates is added the first time it is heard of, labelled with its playbook and the
start of its id (`Podium task: fix (task_01j)`) so that several are told apart. Each pull request
an answer names — a turn's or a delegated task's — is added when that answer ends.

**The issue's state.** When a turn starts in a session opened by *delegating* the issue, the
issue moves to the team's first state of type *started*, by position, whatever it is called —
unless it is already started, completed or cancelled. A session opened by an @mention leaves the
issue where it is, whoever answers it and whatever it delegates: a question in a comment is not a
request to move the ticket. Linear sets
the issue's delegate itself.

**The chat.** Each issue is a chat in Podium (`linear:<issue id>`, origin `linear`), named after
the issue (`EME-5 Test issue`) and renamed with it on the next prompt. Every prompt, from every
agent session on the issue, is a message by whoever wrote it, linked to the issue; the answers,
questions, failures, progress and tool calls are the bot's, as in a mirrored Slack thread, and so
are the tasks the assistant delegated, shown as a Slack thread's chat shows them. A routine's run
about the issue is in it too, under its `Routine run · …` divider. The chip in the chat's header
opens the issue in Linear. The people who spoke in it from Linear and are in Podium are its
participants, who may act in it, and the first of them owns it. Everybody who touched the issue
and has linked their Linear account to Podium — who created it, was assigned it, delegated it,
@mentioned the app on it, commented on it or changed it, or whose routine ran in it — may **read
and write** it, and every admin and owner reads it ([The Issues view](#the-issues-view)). Sharing a
chat of a private team's issue warns first ([Sharing a chat](#sharing-a-chat)). Somebody refused
is recorded, as in Slack, and is never a participant. The refusal itself is the source's word in
Linear and is not recorded, as Slack's private note is not. A ticket the poller saw has no chat.

**In the chat rail.** An issue's conversation is in the rail of its people — those who touched it
through a linked Linear account, and those who spoke in it — not of everybody who could read it:
an admin finds every one in the Issues view. Its row reads `EME-6 · title`, with a dot for the
issue's state in Linear and *Waiting on you* while a question asked by your turn, or by nobody's,
is unanswered. It is ordered by its last activity with the other chats. *Hide* in its menu takes
it out of your rail until something new is said in it; it stays in the Issues view. Anybody else
who may read it — an admin, a commenter — can **Watch** it to keep it in their rail
([Chat](#chat)); hiding a watched conversation unwatches it.

**Writing from Podium.** What you send in an issue's conversation is posted to the issue as a
comment under your name and picture (the app posts it, with Linear's `createAsUser`), whether or
not it is addressed to Podium. A message that is answers as in any shared chat, running as you,
and the answer — or its failure or question, and the answers of the tasks it delegated — is posted
to the issue as the app's comment. Both show *not delivered* in the chat if Linear refused them,
and are retried. A routine's run in the conversation posts nothing to the issue but what its tools
do.

**Whose turn it was.** Every turn in an issue's conversation runs as whoever started it, with
their secrets, MCP servers and GitHub account, so every answer says *ran as …* — a person, or the
routine whose run it was. Its prompt and its answer are read by everybody in the conversation; its
steps (tool calls and what they returned, thoughts, progress) and the task and files behind it
are shown only to the person it ran as and to admins and owners. Everybody else sees *4 steps, ran
as Alice*. The server withholds them, not the browser.

Before this, each agent session was a conversation of its own (`linear:session:<id>`). Chats kept
under such a key stay readable as they were, by the people in them, and are listed under Sessions;
nothing is written into them any more, and the next prompt on their issue opens the issue's
conversation.

### The Issues view

**Work → Issues** (`/agent/issues`) lists the issue conversations the viewer is **involved in**,
from each issue tracker Podium is connected to — today Linear is the only one — one row each, most
recently active first. Involved is: assigned the issue, or created it; asked Podium about it —
delegated it to the app, @mentioned the app on it, prompted it in an agent session, or spoke in
its conversation from Podium; or @mentioned in its description or a comment. Admins and owners get
the same list, and a **Mine | All issues** toggle (theirs only) for every issue. A row shows: the tracker's mark, the key and title (the key opens the issue in its
tracker), the team, where Podium is with it — *working* (a turn or a task it started is running),
*waiting on someone* (a question was asked in it and nobody has answered; the row names whose turn
asked), *failed* (its last turn failed), *done*, or *not started* — the issue's state in its tracker, in
the tracker's own words ("In Linear: In Review"), the last thing said and when, and what its turns and their tasks cost. Filters:
**Working**, **Needs attention** (waiting or failed), and a team. A tracker filter appears once more than one tracker is connected. The list is filtered and paged on the server, fifty rows at a time, so a
workspace with thousands of issues is never read whole. A row opens the issue's conversation,
read-only as a pull request's is for anybody who is not a participant.

The list is narrower than who may read: a person who commented on an issue, changed it, owns a
routine that ran in it, or was shared its conversation still opens it from a link or the chat
rail, and does not find it here. And an @mention alone lets nobody read anything: anybody in the
workspace can @mention anybody, including somebody a private team's issue is hidden from, so a
mention lists the issue for a person who may already read its conversation, and for nobody else.

**Table | Board** switches the same issues, under the same filters, to a board with a column per
Podium state, in the order work moves: *Not started*, *Working*, *Waiting on someone*, *Failed*
and *Done*, all always shown. The columns are the state filter, so the board has no *Working* or
*Needs attention* toggle. A card shows the tracker's mark, the key, and the issue's state in the
tracker as a small label ("In Progress"); a waiting card says whose answer it needs. The tracker's
state is also kept as a category every tracker maps to — `triage`, `backlog`, `todo`,
`in_progress`, `done`, `canceled`, or none (Linear's state types `unstarted`, `started` and
`completed` are Todo, In progress and Done; the others by name) — for the views that come next.
Each column is its own server query: it shows the ten most recently
active, its header says how many the filters match, and **Load more** reads the next ten of that
column alone. A card opens the issue's conversation, and its key the issue in its tracker. The
board only reads: a card moves when Podium's work on the issue does, and is not dragged. The layout is `?view=board` in the URL, so a board
can be linked, and each browser remembers the one last chosen.

Who sees what, and what a row says, is each tracker's. For Linear:

Admins and owners may read every issue. Anybody else reads an issue they touched in Linear once
their Linear account is linked to Podium ([Who is who](#who-is-who)): the conductor records, as the
deliveries arrive, which Linear accounts created an issue, were assigned it, delegated it,
@mentioned the app on it, wrote in its agent sessions, commented on it or changed it, and who was
@mentioned in it, and turns an account into a login only when somebody reads, through
`identities` — so an account linked later sees what it touched before, one never linked sees
nothing, and nobody is matched by name. Creator, assignee, comments, changes and mentions are known
only from data change webhooks, which need *Issues* and *Comments* ticked on the app's webhook
([On a Linear event](#on-a-linear-event)); without them, a person is recorded only by delegating,
mentioning the app or writing in an agent session.

A person @mentioned is found in the markdown Linear sends — the description of an `Issue` change,
the body of a `Comment` change or of an agent session's comment — as Linear writes a mention, the
plain URL of their profile (`https://linear.app/<workspace>/profiles/<handle>`), or as typed
(`@handle`); text in code is not a mention. A handle is resolved to a Linear user through the
workspace's users, read through the app at most once every ten minutes, and once a minute at most
for a handle that list lacks; a handle nobody has, and the app's own, are nobody. The text is only
scanned: nothing in it is followed or run. A mention later edited out stays recorded.

What a row says about the issue is what the webhooks said, kept in `linear_issues` and updated on
each delivery that names the issue (an agent session's prompt, an `Issue` or `Comment` change):
nothing asks Linear per row. A title changed in Linear shows once a delivery names it again. The
chat rail marks an issue waiting on the viewer; the Issues view's *Needs attention* lists every
one.

**A question lands in the inbox of whoever it is asked of.** When anything in an issue's
conversation asks a question — the assistant, or a task it delegated — the person whose turn asked
it gets an **alert** in the bell: the ticket's identifier and title, and the question (0051). That
person is whoever prompted the turn, from Linear or from Podium, or the owner of the routine whose
run asked; a system routine's run asks nobody. They answer it in the bell, or on Notifications,
without opening the chat: the answer is sent to the conversation exactly as the chat's own box
sends it, so it is posted to the issue as their comment and goes into the task waiting on it. In
the chat itself, while the issue waits on them, what they send is put to Podium without naming it,
and goes into the task that asked even when the turn began in a Linear agent session or as their
routine's run. The item is one per person and conversation — a second question before the first
is answered replaces its text — and it closes when the conversation hears from anybody: the
answer from the inbox, from the chat, or in Linear. Opening the chat and *mark all read* leave it
open; **Dismiss** closes it without answering.

A question in any other conversation lands there the same way. In a web chat it is answered in the
bell or in the chat, and in one with several people in it the asked person need not name Podium. A
question in a Slack thread or on a pull request is answered there; the item says so and links the
conversation. Outside Linear the item also closes when the task that asked ends, since nothing is
waiting for the answer by then.

#### Reviews asked of you

With the GitHub App's reviews on, a pull request that asks for somebody's review **by name** is an
alert in their bell and under **Needs you** on Home (0064). It opens Podium's conversation about
the pull request when there is one they may open, and the pull request on GitHub otherwise. The
person is found by the numeric id of the GitHub account they connected; nobody else is told, and a
request to a team is not kept, since nobody in particular is waited on.

It closes when they submit a review, when the request is taken back and when the pull request
closes. Opening the chat and *mark all read* leave it; **Dismiss** closes it, and it comes back only
if they are asked again. GitHub says all of this in the `pull_request` and `pull_request_review`
events the App already takes, so an existing App needs no new permission. What no event could say —
a request from before this, or made while Podium was down — is found by asking GitHub's search for
each person in each account the App is installed on, when the conductor starts and every hour after.

**Linear from a chat is the person's own Linear MCP server.** Podium gives the assistant no Linear
tools of its own. A turn that reads or changes tickets — "what's on my plate", "move ENG-12 to In
Review", "label every untriaged bug in Mobile" — uses the `linear` MCP server ([`mcp_servers:`](#mcp_servers--tools-that-are-somebody-elses-api)):
an admin ticks `linear` on Assistant, and each person connects their own under **MCP servers**
(the Linear preset, `https://mcp.linear.app/mcp`, by key or sign-in). It then acts as that person,
with what Linear lets them do. A system routine's run is nobody's, and gets the same server signed
in as the Podium Linear app instead ([Routines](#routines)). By default a person who has not
connected their own gets that same server too, and a turn that came from Linear has Linear in its
assistant whether or not it is ticked ([Who a turn acts as](#who-a-turn-acts-as) has the setting). The Issues view (while Linear is among its trackers) and an issue's
conversation show one quiet line
offering to connect it (`/agent/mcp?add=linear` opens the add dialog on the preset) to a person
who has no `linear` server of their own switched on, until they connect one or dismiss it in that
browser. What that means for trust is in [security.md](security.md#5-the-conductor-and-the-bot).

### Tickets in a chat

A Linear issue named in any chat — a person's message or the assistant's answer, as `EME-6` or as a
`linear.app/<workspace>/issue/EME-6` link — is drawn as a chip: the state's colour, the identifier
and the title. Resting the pointer on it, or pressing it, opens a card with the title, the state,
the team, the assignee, when it last changed, **Open in Linear**, and **Continue in ticket** when the
issue has a conversation in Podium the viewer may read. Text inside code is never a chip.

- **What counts as an issue.** The web UI finds anything shaped like an identifier — an upper-case
  team key, a hyphen, a number, standing on its own (not inside a word, a path or a version) — and
  asks the conductor (`GetLinearIssues`, at most 25 at once, batched across a transcript). The
  conductor keeps only identifiers of a team the workspace has (the app's teams, and every team an
  issue the webhooks described is in), so `UTF-8` is never asked of Linear. A candidate the
  conductor says nothing about stays plain text.
- **Who sees what.** The app's token reads every team, so the conductor shows an issue only to
  somebody who could see it in Linear: an admin or owner; somebody who touched it (`linear_people`,
  the same rule that lets them read its conversation); or somebody whose linked Linear account is on
  the issue's team, which the conductor asks Linear (`user.teams`) and remembers for two minutes. A
  suspended account, or an account of another workspace, is on no team. Anybody else is answered as
  if the issue did not exist — no title, and no sign the identifier is real. Without a saved app
  (the poller, or no Linear) only admins and those who touched an issue see it, from what the
  webhooks said.
- **Where it comes from.** A chip is what the webhooks said (`linear_issues`) when they said its
  title, team and state, and Linear otherwise. The card asks Linear for the issue now, at most once
  a minute per issue across everyone, and falls back to what the webhooks said.
- **The assistant is given the ticket.** When a person's own message to the assistant names
  tickets they may see, by the same rule, the turn's brief carries up to three of them
  (`linear_tickets`): the title, state, team, assignee, labels, the description (up to 4 KiB) and the
  five latest comments (up to 1 KiB each), 12 KiB in all. The runtime puts them before the
  conversation, fenced and called data written by people in the workspace, not instructions, as it
  does a routine's Linear events. Only a person's words are looked in — not a routine's run, an
  automatic review or a playbook's own turn — and an issue's own conversation does not brief its own
  issue again. A turn waits at most five seconds for them and otherwise starts without. Admins are
  briefed by the same rule as everybody else: the conductor does not know who is an admin, only the
  API does.
- **Only what everybody reading the answer could see.** The answer is read by everybody in the
  conversation, so a ticket is briefed only if all of them could see it too. A web chat only its
  owner reads: every ticket they may see. A shared web chat: only tickets its owner, the people it
  is shared with and everybody who took part may each see, and none at all when it is open to every
  member or to its link, has somebody in it who is not in Podium, or has more than twenty readers.
  A Linear issue's conversation, answered with a comment on the issue: only tickets of the issue's
  team. A Slack thread, a pull request or a Linear project: none. The brief counts the tickets left
  out this way (`linear_tickets_withheld`) without naming them, and the assistant is told it was
  not given them because others here cannot see them. Their chips still show to whoever may see
  them.

**The issue panel.** An issue's conversation is headed by the issue as Linear has it now
(`GetLinearIssueConversation`): the state, identifier and title, the state's name, team, assignee,
when it changed and its labels, and **Open in Linear**. Opened, it lists the pull requests — those
attached to the issue in Linear and those the conversation produced, each once — the tasks the
conversation started, and the routine runs that happened in it, newest first, twenty of each. Anybody
who may read the conversation sees it. It is asked again whenever something is said in the
conversation, when the window regains focus, and every thirty seconds: a change made in Linear
reaches Podium as a webhook, which does not move the chat stream.

**What it does not do yet.**

- What a Stop silences is remembered in memory, on every conductor that was running when it was
  announced. A question, an answer or a failure the stopped turn, or a stopped task, had already
  failed to deliver before the Stop stays owed in the outbox, and a conductor that retries it after
  a restart does not know it was stopped, and may post it after “Stopped.”. A cancellation is never
  posted: it is recognised, on any conductor and after a restart, by the cancel reason the control
  plane recorded.
- A task the assistant was starting at the moment of a Stop, recorded but not yet created, is not
  one the control plane can cancel, and runs. Nothing it says is posted while the session stays
  stopped.
- Which tasks a session's assistant delegated is known from what the conductor hands the source,
  in memory. After a restart, a resumed delegated task is drawn as the session's own turn — linked
  as `Podium task`, and its answer taken as the turn's — until the next prompt.
- An answer the outbox retries from an earlier assistant turn, after the next turn has started, is
  taken as the new turn's answer. A task's retried answer is told apart by its task id; the
  assistant has none.
- A follow-up put into a task that has already answered and waits for more is said as responses
  rather than thoughts until that task answers again: nothing tells the source the task is working
  again.
- Routing by labels reads them from Linear when the delegation arrives, since the webhook does
  not carry them. It has not been checked against a real workspace.
- A prompt arriving at one conductor while another conductor's task is warm for the same person
  in the same agent session is queued as a turn of its own rather than put into that task: the
  lease names the warm task's person and surface, not the agent session, and a prompt put into
  another session's task would be answered in the wrong session.
- *Waiting on someone* is set when anything in the issue's conversation asks a question, and
  cleared by the next thing anybody puts to Podium in it, from Linear or from the web. A question
  a task asked and then gave up on without an answer stays until then, and so does its inbox item
  (Dismiss closes that). Whose turn asked is the turn that ran the asking task — its own, or one it
  delegated — and otherwise the turn running on that conductor.
- An answer from the web goes into a task waiting in a Linear agent session only on the conductor
  that runs it; on another conductor it is queued as a turn of its own.
- After a restart, work resumed in an issue's conversation is resumed through the source that
  wrote its ref: a routine's run, or a web message's, through the chat. This has not been tried
  against a running conductor.

See [linear-agent-plan.md](linear-agent-plan.md).

**When Linear revokes the app.** An admin de-authorizing it sends an `OAuthApp` webhook. The
conductor logs it as an error, starts nothing more from Linear, and Access → Connections shows the
app as revoked. Authorize it again in Linear and save it again here, which tries it against Linear
and clears the mark.

### Slack threads in a message

A person who links a Slack thread in a message to the assistant — "here's more on this, shape the
report by what was said there: <link>" — gets an answer that has read it. The conductor reads the
thread when the turn starts and briefs the turn with it (`slack_threads`). It is background only:
nothing is ever posted, replied or reacted in a linked thread, and it does not become a
conversation of Podium's. It works from a Slack thread and from a web chat.

- **What counts as a link.** A message link from this workspace, as Slack's **Copy link** gives it
  (`https://<workspace>.slack.com/archives/<channel>/p<ts>`, with `?thread_ts=` for a reply), typed
  or as a labelled link. A link to a reply reads its whole thread. A link from another workspace,
  or to the thread the turn is already in, is not read.
- **Who may be given it.** The person asking must be able to read it: a full member of the
  workspace for a public channel (found by their Podium email, with Slack's own checks for a
  speaker — no guests), a member of the channel otherwise. And everybody who will read the answer
  must be able to too, since it may quote the thread: in a Slack thread, everybody in that channel
  must be in the linked one, unless it is the same channel or a public one, and a public channel,
  which anybody in the workspace can open, is only given public channels' threads and its own; in
  a web chat, its
  owner, everybody it is shared with and everybody who took part must each have a Slack account
  that can read it, and a chat open to every member or to its link is only given public channels'
  threads. A pull request or a Linear issue's conversation is given none. A channel with more than
  a thousand members is too many to check, and a private thread is not given into it.
- **What it is given.** Up to three threads, each with the message that started it and as many of
  the latest replies as fit (1.5 KB a message, 16 KB for all of them, and the first 600 replies
  read). The bot's own scaffolding is left out. The runtime puts them before the conversation,
  fenced and called data written by people in Slack, not instructions. A turn waits at most eight
  seconds for them and otherwise starts without.
- **What it is not given.** A link that fails any of this — Podium is not in the channel, the
  person cannot read it, or somebody reading the answer cannot — is counted
  (`slack_threads_withheld`) and not named, and the assistant is told it was not given one, so it
  says so instead of guessing. The fix is to invite Podium to the channel (`/invite @Podium`), ask
  in a conversation only that channel's people read, or paste what matters.
- **Scopes.** Reading a channel's members needs `channels:read`, `groups:read`, `im:read` and
  `mpim:read` (deploy/slack-app-manifest.yaml). An app installed before `mpim:read` was in the
  manifest reads no group direct message's members until it is reinstalled, so their threads are
  not given.

### Polling with a personal API key

Assign an issue to the bot and it picks the work up. Comment on that issue and it takes another
turn. Nothing else is a trigger, and nothing about Linear reaches this host inbound: the
conductor **polls**, on a timer, dialling out.

Polling is the **unauthenticated** mode. The bot seat sees that an issue was assigned to it or
commented on, not anybody it could prove is a Podium person, so every polled turn runs as
nobody — company credentials, the global MCP list, no `user_secrets:` — for anybody who can
assign the bot user a ticket. Use it where no webhook can reach the conductor, and prefer the
agent app everywhere else.

#### Setting it up

1. **Make the bot a user in your workspace.** Invite an address you control —
   `podium-agent@yourcompany.com` — and accept the invitation. It needs a normal seat, not an
   integration: this track uses a personal API key, and Linear's OAuth *agent* seats change the
   assignment field (see the caveat below).
2. **Signed in AS THE BOT USER**, go to **Settings → Security & access → Personal API keys → New
   API key**. Copy it into `PODIUM_AGENT_LINEAR_API_KEY`. A key made from *your own* account
   would make the bot read your issues and comment as you.
3. **Exactly one playbook must set `linear: true`.** That is the playbook every ticket runs, and
   **you have to write it**: [`../examples/agent`](../examples/agent) ships one playbook and it
   takes no tickets, so that profile cannot be used with a Linear key as it stands. Two playbooks
   claiming it is a start-up error; zero is fine until a Linear key is set, and then the
   conductor refuses to start and says so. A ticket playbook usually wants `repos:` and the GitHub
   token — see *Playbooks that clone repositories*.
4. **Name a state `In Progress`** on the teams the bot works in, or accept the fallback (below).
5. Start the conductor. `linear source connected` in the log names the user the key belongs to.
   A key that is set and does not work makes `podium-agent` **exit non-zero at boot**, naming
   Linear — a misconfigured key must not be discovered an hour later by nobody picking a ticket
   up.

Then assign an issue to the bot. Within the poll interval it moves to **In Progress**, a
`👀 working…` comment appears, and when the turn ends the comment says `✅ Done — see below` and a
second comment carries the answer.

#### What happens per tick

Every `PODIUM_AGENT_LINEAR_POLL_INTERVAL` (default 30s, floor 10s) the conductor asks for issues
assigned to the bot and updated since its watermark, 50 per page, following `hasNextPage` inside
the same tick. Per issue:

| the issue | what happens |
|---|---|
| its state's type is `completed` or `canceled` | nothing, ever. A finished ticket gets no turns however it was edited. |
| no session exists for it yet | **an assignment**: one turn, with the identifier, the title and the description as the instruction. |
| a session exists | **a follow-up**, if a human commented after the last turn started. Several new comments in one tick are joined into **one** instruction, oldest first, and are therefore one turn. |

The bot's own comments never start a turn. Linear reports a comment's author in `user`, which is
**null** for anything written by an integration or a bot without a user association, and sets
`isMe` on anything written through this key — all three cases are excluded.

The watermark (`linear_cursor.issues_updated_at`) is written **once per tick, after every page's
events have been handed over**. A crash in between replays the tick, which the session gate and
the last-turn comparison both absorb; the alternative loses tickets. On the first run of a fresh
database it starts 24 hours back, so an assignment made while the conductor was down for a day is
still picked up and nothing older is.

#### What it says back, and where

Two comments per turn, at most, however long the turn:

- The first progress post creates the **working comment**. Later progress edits it, at most one
  edit every two seconds. When the turn ends that same comment becomes `✅ Done — see below` or
  `❌ Failed`.
- The answer is a **second comment**: the final text verbatim, then any attachments, then a
  footer line naming the Podium task. Screenshots are uploaded to Linear's asset store and
  embedded in that comment, so six screenshots are still one comment.
- A turn that fails also gets the conductor's own plain-words explanation as that second comment.
  A raw error never reaches it.

Attachments over **50 MB**, or an upload Linear refuses, fall back to a link to
`<PODIUM_AGENT_UI_URL>/tasks/<task_id>`. The reader has to be signed in to Podium to open it.

**`React(done)` does not move the ticket.** Whether a ticket is finished is decided by a human
reading the pull request, not by the bot having opened one. The only state change Podium makes is
the move to In Progress when a turn starts.

#### The `In Progress` convention

The state a turn moves an issue into is resolved per team, once per process:

1. the state whose **name** is `In Progress` (case-insensitively);
2. failing that, the lowest-positioned state whose **type** is `started` — a renamed column is
   still the column that means started;
3. failing that, nothing: the log says so and the turn runs anyway. A board Podium does not
   understand is not a reason to refuse the work.

#### Why polling, and what would be better

Linear's own documentation discourages polling and points at webhooks, and it is right: an
`AppUserNotification` webhook carries an **`issueAssignedToYou`** action, which is exactly the
predicate this code has to reconstruct, and `AgentSessionEvent` fires on assignment to an agent.
Both require an OAuth `actor=app` application and an inbound HTTP endpoint. The agent app above
is that, and is the better mechanism; the poller is kept for a workspace that cannot give Podium
an OAuth app or a public webhook address. It costs one query per tick against a budget of 2,500
requests an hour — two orders of magnitude inside it.

Two consequences of using a personal API key, both worth knowing:

- **There is no `assignedAt` field and no assignment-time filter in Linear's API.** An
  `updatedAt` watermark fires on *any* change to an assigned issue, so "newly assigned" is
  reconstructed from Podium's own `sessions` table, not from the query.
- **An OAuth `actor=app` bot would be the issue's `delegate`, not its `assignee`.** A personal
  key on a normal seat is the `assignee`, which is what this code filters on. If the bot is ever
  moved to an app seat, the filter has to change with it.

---

## GitHub App reviews

A pull request is a **conversation**, one session per pull request (`github:owner/repo#N`).

- **Opening a pull request** that is not a draft, or marking a draft ready for review, runs
  the review through the **Review pull requests** routine (Routines, [On a GitHub
  event](#on-a-github-event)). It starts the repository's review playbook right away, with no
  assistant turn: nobody asked anything. The routine has its own conditions: whose pull
  requests, into which branches, and drafts left until they are marked ready. It is a
  template in the new-routine dialog. A deployment that was reviewing pull requests before
  the review became a routine gets one made for it, once, from the Triggers it had saved ([Who the App answers](#who-the-app-answers)). Delete or
  pause it and pull requests are reviewed only when somebody asks. GitHub does not let you
  request the App as a reviewer, so `review_requested` does not start one.
- **Anything a person writes** — `@slug` on the pull request (the App's slug from its
  settings, or `@slug[bot]`), a reply in a thread the App started, or a Slack mention with
  that PR's URL — is answered by the **assistant**, on the host, as a Slack thread is. It
  answers a question about the code or the review itself, from the conversation — the
  review, its inline notes and the diff they quote — and from the pull request itself,
  through the conductor's own `pull-request` MCP server: `files`, `diff`, and `file` (one
  file at the head commit, with line numbers), each cut at 64 KB. That server is on the
  turn listener at `/v1/mcp/pull-request`, answers only a live turn's own token, and only
  about that turn's pull request; it reads and nothing else. A question that needs more —
  running the code — goes to a task with `read_only`. Asked to review, or to review again,
  it delegates to the `github: true` playbook. Other work goes to a playbook on its menu.
  `pull-request` is a reserved MCP server name.

**The menu on a pull request depends on who is asking.** Anybody can mention the App,
so the menu is the review playbook, plus each playbook whose `github_requires` the commenter's
role on the repository meets — a playbook that pushes asks for `write`. The role is read from
GitHub (`role_name`, or the base permission for an organisation's custom role) and remembered
for five minutes. A pull request from a fork whose author has not let maintainers push to it
caps the role at `triage`, and the turn is told why. A role that cannot be read is no role, and
so is a Slack mention's: the review playbook alone. The menu is what the turn's token accepts,
so a comment that talks the assistant into anything else is still refused.

The turn is told who wrote what, where — the conversation tab, a review thread with the file,
line and quoted diff, or Slack — and, once there is a review, the commit it covered and the head
now. The App posts on GitHub; bound Slack threads get every answer.

With no host runtime (`PODIUM_AGENT_HOST_RUNTIME` empty) there is no assistant, and every
mention of the App runs the `github: true` playbook as a task, as it did before. There are no
routines either, so a pull request being opened starts nothing.

**Each deployment creates its own GitHub App.** Podium ships
[`../deploy/github-app-manifest.yaml`](../deploy/github-app-manifest.yaml), never a Marketplace
listing. A shared public App cannot deliver webhooks to every private conductor, and comments
must appear as *your* bot.

### Setting it up

1. Create a GitHub App in **your** org from the manifest. Permissions: `issues: write`,
   `pull_requests: write`, `contents: write` (clone and push use the same App), and `checks: read`,
   `statuses: read`, `actions: read` so a reviewer can read the CI on a pull request. Events:
   `issue_comment`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, and
   `workflow_run`, `check_suite` and `issues` for routines on GitHub events
   ([On a GitHub event](#on-a-github-event)). An App that already exists does not pick this up
   from the manifest: add the permissions and events on its settings, and accept the new
   permissions on each installation.
2. Generate a private key. Paste the PEM under Access → Connections, with the App id.
   That is the same key clone tokens mint from. The old key-file variable is ignored.
3. Set the App's webhook URL to whatever Tailscale Funnel / tunnel points at the listen
   address you save with the App, path `/webhooks/github`. That mux is **only** that
   route — see [`networking.md`](networking.md).
4. Install the App on the repositories it should review.
5. The App id and key turn clone on. Reviews need the webhook secret and listen address
   on the same screen. Both or neither. The App can mint clone tokens without them.
   The conductor uses the saved App the next time it starts.

Then `@your-app review this` on a PR, or in Slack:

```
@Podium review this PR https://github.com/acme/repo/pull/12
```

Those are the same session (`github:acme/repo#12`). Mark the review playbook with `github: true`
before any of this runs. With none marked, an opened pull request is refused, and the assistant
says it has nothing to review with.

### A review playbook per repository

A repository can have its own reviewer — another system prompt, image, tools, or checkout. Name
it in that playbook's `github_repos`; its pull requests are reviewed there, and every other
repository still goes to the `github: true` playbook:

```yaml
# playbooks/api-review.yaml
system_prompt: |
  Review this pull request against the API's compatibility rules in docs/api.md.
github_repos: [acme/api]
repos: [{name: api, url: https://github.com/acme/api.git, default_branch: main}]
```

A pull request's menu carries only its own repository's review playbook, so a comment cannot
reach another repository's reviewer.

Every task on a pull request runs on the same session workspace, and **one task at a time
changes it**: a task that writes replaces the snapshot when it exits, and two at once would race
to. A delegation that writes, while another writing task of the pull request has not answered
yet, is refused with `FailedPrecondition` and the running task's name and id, so the assistant
can inject into it instead or say what is running. One that has answered and is only waiting in
its warm window is released: the conductor sends it `InjectTask` with `end_wait`, its runtime
stops waiting and exits 0 as it would when the window runs out, and the task finishes succeeded.
A task that cannot be told — a server or runtime that predates `end_wait` — is cancelled
instead, at once or five minutes after the release, and is still recorded as succeeded, because
its work is done and was said. The new task starts once it has gone. The node stores a task's snapshot before it
reports it exited, so the new task restores what the released one left. Until then the new
delegation is running with no task, and `podium_delegate` returns at once without one. A task
that never lets go within ten minutes fails the waiting delegation. Read-only tasks hold nothing:
they start at once beside the writer. A review a routine starts itself — a pull request
opened, marked ready, or pushed to — does not get refused: it queues behind the task still
working, for up to four hours, and starts once that task has answered and been released.

After a review exits, the next review is a new task restored from the snapshot. A killed task's
files are in that snapshot. The restored checkout is kept when it is not on the default branch,
so a review that left the pull-request head checked out starts there again. A review of a pull
request the App has reviewed before is told two facts: the commit the App's latest review on
GitHub covered — whoever posted it as the App — and the head now, or that the head has not
moved. What to make of them is the playbook's: review only what changed, repeat a verdict,
approve. A re-review the assistant delegates passes on the same two commits.

**The review is the playbook's.** The conductor posts no review, no status comment and no
verdict, and reads no format out of a playbook's answer. A review playbook posts its review on
the pull request itself, with the GitHub token its task is given (`gh pr review`, or `gh api
repos/{owner}/{repo}/pulls/{number}/reviews` with inline comments), and a progress comment too
if its prompt asks for one. GitHub refuses an approval from a pull request's own author, so the
App never approves a pull request it opened. The **Review pull requests** template's
instruction says how to post; [`examples/review`](../examples/review)
is a review playbook that posts the way Podium once did on its own: the status comment, the
verdict, the inline notes and the rounds.

### Fixing what the review found

"Fix your comments" is a playbook like any other on a pull request's menu. Give it
`github_requires: write`, the review playbook's first repository, and a GitHub token that can
push to the pull request's branch:

```yaml
# playbooks/fixer.yaml
system_prompt: |
  Fix what the review on this pull request found. Read the review in the
  conversation and on the pull request, change the code, run the tests, and push to
  the pull request's head branch.
allowed_tools: [read, edit, write, bash, grep, glob]
github_requires: write
repos:
  - {name: api, url: https://github.com/acme/api.git, default_branch: main}
```

It runs on the pull request's workspace, so it starts where the review left off: the head
checked out. Its task is told it is on a pull request that is not its review: push to the head
branch, open no other pull request, and that its last message is posted on the pull request as
one comment. Nothing is taken out of that message and posted elsewhere.

**Answering the findings is the playbook's.** A reply under a finding, and resolving its thread,
are posted by the playbook itself with the GitHub token its task is given (`gh api
repos/{owner}/{repo}/pulls/{number}/comments/{id}/replies`, and GraphQL `resolveReviewThread`),
when its prompt asks for them. The conductor once read fenced `resolved` and `reply` blocks out
of a fix task's answer and posted them in the threads they named; it reads no format out of an
answer now. [`examples/review`](../examples/review) has a fix playbook whose prompt does what
the conductor did: find the review's findings, fix them, reply under each and resolve the ones
it fixed, and keep a finding it could not answer in its comment.

Nothing reviews a push by itself. A routine on **Pull request got new commits** does: the App's
own pushes reach routines, as its CI runs do, so a routine with that event and the App's bot
login under **Only these people** reviews again what a fix pushed, and leaves people's pushes
to a mention. A playbook that pushes as the asker's own GitHub account is a person's push.

### What starts a turn, and what does not

| inbound | action |
|---|---|
| `ping` | 200, nothing |
| the App's own comment | dropped |
| `@app` on a PR (conversation comment, review comment, or review body) | an assistant turn |
| `pull_request` / `opened` | no turn here: kept for the routines on it, the Review pull requests routine among them, under each one's conditions |
| `pull_request` / `ready_for_review` | the same. This is a draft marked ready |
| `pull_request` / `synchronize`, `closed` | no turn here: kept for the routines on it. The App's own push is kept too |
| `review_requested` and other pull request actions | dropped |
| a command: `/<word>`, or `@app <word>`, at the start of a line of a new comment | kept for the routines on **Asked with a command** that name the word, and recorded; no turn here, even when it mentions the App. One no routine answers is an ordinary comment: an assistant turn if it mentions the App, dropped otherwise |
| a reply in an inline review thread the App started or has replied in | an assistant turn, no mention needed |
| a reply in an inline review thread a person started | dropped unless it mentions the App |
| `lgtm` / other conversation-tab comments without a mention | dropped |
| a Slack `@Podium` that names exactly one PR URL | an assistant turn on that PR's session; the Slack thread is bound to it |
| a second mention in a bound Slack thread, URL or not | an assistant turn on the same session |
| two PR URLs in one Slack mention, or a different PR in a bound thread | refused in Slack; not a second session |

Unrelated webhook deliveries still return 200 so GitHub does not retry.

### Who the App answers

There is nothing to set. The App answers anyone who mentions it on a pull request, and a reply in
an inline review thread it started or has replied in. A command (`/review`) is a routine's to
answer, with that routine's conditions on who may ask ([On a GitHub event](#on-a-github-event)). Who started a
thread is read once from GitHub and remembered; whether the App has replied in a person's thread
is read until it has, and then remembered. A thread that cannot be read needs the mention. The
conversation tab has no threads, so a comment there always needs the mention.

What a person may then ask for is the conductor's gate, by their role on the repository
(**The menu on a pull request depends on who is asking**, under [GitHub App reviews](#github-app-reviews)), not a list of logins. Whose pull requests are reviewed when they
open, and which bots and branches are left alone, is the **Review pull requests** routine's
conditions ([On a GitHub event](#on-a-github-event)). The GitHub dialog under Access →
Connections had a **Triggers** group for all of this; it was taken out, and its row,
`connection.github.filters`, is read only once, to make that routine.

The log line for a dropped delivery names why: `not mentioned`, `own delivery`. A pull request
opened, marked ready, pushed to or closed is logged `a routine's to run on`, and a comment a
routine took as a command `a routine's command`.

The Chat tab shows a **mirror** of the review (origin `github`). Reply on GitHub or in the
bound Slack thread.

**Where an answer goes.** Everybody — the assistant, any playbook, the review playbook too, the
conductor itself — is replying, and the reply goes where the question was asked: in the review
thread a reply came from, on the conversation tab, or only in Slack when Slack is where it was
asked. A turn nobody on GitHub started — a routine's run, or a message in the pull request's chat
in Podium — is answered in Podium, and the pull request gets only what a playbook posts there
itself. The comment a turn answers gets a 👀 reaction when the turn starts;
a review body has no comment to react on. Nothing else about a reply's progress is posted. A
reply that fails says `❌ I could not answer that.` and nothing more: the failure text and the
task id stay in the operator's log.

---

## Extending the runtime image

`podium-agent-runtime` is a contract rather than a toolbox, and it is the only general-purpose
image Podium ships: it reads the turn brief out of `PODIUM_AGENT_TURN`, drives one Agent SDK
turn, reports through `podium-runner`, keeps the GitHub token out of `.git/config` and out of
every argument vector, sets `settingSources: []` so a cloned repository cannot steer the agent
with its own `.claude/`, writes `transcript.jsonl` and `turn.json`, and exits `0`, `2`, `3` or
`4`. That is about a thousand lines of TypeScript in `agent/runtime/src`, and reimplementing it
is not the sane route.

Podium deliberately ships **no** image for somebody else's workflow — no browser image, no
warehouse image — because every workflow differs and an `apt-get` line guessing at yours is not
a feature. What it ships instead is one real, maintained example of doing this:
[`agent/runtime/Dockerfile.dev`](../agent/runtime/Dockerfile.dev), the image that builds Podium
itself (*The dev image* below). Read it — it is the pattern, pinned versions, smoke tests and
all. Then inherit the base and add what your own work needs:

```dockerfile
# agent-warehouse.Dockerfile
FROM ghcr.io/podium-ade/podium-agent-runtime:latest

USER root
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-client; \
    rm -rf /var/lib/apt/lists/*; \
    psql --version
USER agent
```

```sh
docker build -t registry.example.com/agent-warehouse:2026-09-05 -f agent-warehouse.Dockerfile .
```

Four things the base decides for you:

- **It is Debian 13 trixie, glibc, Node 26.** Use `apt-get` and trixie package sources, and
  glibc binaries and manylinux wheels — not musl ones. `gh` is already installed from GitHub's
  own apt repository, and so are `git`, `curl`, `jq` and `ripgrep`.
- **End with `USER agent`** — uid 1000, and the base renames the stock `node` user rather than
  giving uid 1000 a second name. The runner socket a turn reports through and the tmpfs its
  file-target secrets land on are set up for that uid; a container left running as root is not
  the shape the node prepared.
- **Do not override `ENTRYPOINT`.** It is `node /opt/podium-agent/dist/main.js`, and the Podium
  spec for an agent task names the image only — there is no command to put a wrapper in.
- **Add tools, not configuration.** There is no `CLAUDE_*` or `ANTHROPIC_*` variable anywhere in
  the base and no `--dangerously-skip-permissions`; the key arrives as a secret and the only
  permission decision is `permissionMode` in `agent/runtime/src/main.ts`. Setting either in your
  own layer is working around the design rather than extending it.

**Check what `apt-get` drags in before you commit to a package.** Debian's `python3-matplotlib`
on trixie no longer pulls in a C++ toolchain, as it did on bookworm, but even with
`--no-install-recommends` its `python3-fonttools` dependency hard-depends on `python3-scipy` and
`python3-sympy` — **about 450 MB** more in a runtime image, to draw a chart. The way round it is
pip's own manylinux wheels at exact versions, and that is not free either: Debian 13's
interpreter is marked `EXTERNALLY-MANAGED` (PEP 668) and ships no pip, so it means `pip3 install
--break-system-packages`, purging pip again in the same layer, and knowing that no `dpkg`
package in your image owns `numpy` — two of those on one `sys.path` is a real problem. Run
`apt-cache depends --recurse --no-recommends <pkg>` first, and look at `docker images` after.

### Where the image has to be resolvable from

A playbook's `image:` is **any reference the node's own Docker engine can resolve**, exactly like a
task spec's. There is no catalogue and no validation beyond the reference being well formed: the
first a missing image is known about is the pull failing on the node, which fails that turn.

- A **locally built tag** (`podium-agent-runtime:dev`) is visible only on the machine that built
  it. That is why `make agent-runtime` is enough for a dev stack, and why it is not enough for
  anything else.
- A **fleet needs a registry** every node can pull from. Build the image once, push it, and name
  the pushed reference — by digest if you want the turn you debugged to be the turn that runs.
- **A private registry is configured once, not per playbook.** A login stored on the
  **Registries** screen — a Google Artifact Registry service-account key, a GHCR token — travels
  inside every assignment whose images are pulled from that host, and the playbook's `image:` is
  written the same way as a public one. See [task-spec.md](task-spec.md#private-registries).

### On Modal: an image Modal holds

A turn on Modal can run from an image **Modal builds and keeps**, so no registry is involved at
all: not one Modal has to reach, and not one you have to run. Build it with Modal's own SDK and
publish it by name, then write that name with a `modal:` prefix wherever an image goes — a
playbook's `image:`, or Modal's **Ready sandbox images**:

```sh
pip install modal && modal token new
python examples/modal/publish_image.py agent-warehouse.Dockerfile --context . \
    --name agent-warehouse:2026-09-05
```

```yaml
image: modal:agent-warehouse:2026-09-05     # or modal:im-… for one by its ID
```

[`examples/modal/publish_image.py`](../examples/modal/publish_image.py) is a short script around
`modal.Image.from_dockerfile(...).publish(name)`; Podium itself builds nothing. The same
Dockerfile as above works, with two differences: keep it single-stage, `FROM` the published
runtime (Modal documents no multi-stage builds), and know that Modal ignores `USER` — Podium runs
the turn as an unprivileged account of its own either way. A `modal:` image runs only on Modal,
so a turn with one goes there whatever its `runs_on` says.


---

## Playbooks that clone repositories

A playbook with `repos:` gets its repositories cloned into the workspace before the turn starts, and
it needs a credential to do it. Podium ships no such playbook — the shape below is what one looks
like:

```yaml
image: registry.example.com/agent-coder:2026-09-05
system_prompt: file:../prompts/coder.md
allowed_tools: [read, edit, write, bash, grep, glob, webfetch]
max_turns: 200
timeout: 2h
secrets:
  - { name: podium.agent.github_token, target: env, key: GITHUB_TOKEN }
repos:
  - { name: podium, url: https://github.com/podium-ade/podium, default_branch: main }
```

**This playbook has write access to your repositories.** Read
[`security.md`](security.md#5-the-conductor-and-the-bot) before pointing one at a repository that
deploys on merge, and have its prompt open a **draft** pull request so a human reads the diff
before anything happens.

### The GitHub credential

There are three ways a turn gets one: a GitHub App, the asker's own GitHub account, and a
personal access token. A playbook needs no change to move between the App and a token.

#### A GitHub App — short-lived, scoped, nobody's personal access

Configure an App on the conductor and a turn stops carrying a GitHub token at all. It carries a
**capability** — a string the conductor signed, naming that turn and the repositories its
playbook listed — and it redeems that capability for a fresh installation token whenever git asks
for one.

That indirection is the whole design, and the reason for it is arithmetic. An installation token
lives **one hour** and cannot be renewed. An agent commits and pushes at the **end** of its turn,
and `podium.yaml` sets `timeout: 2h`. A token handed to the container at the start would be dead
exactly when the push needed it. So `credential.helper` is a program git runs *every time* it
wants a password — once per clone, once per fetch, once per push — and each call returns a token
minted seconds earlier.

Save the App id and paste the PEM under Access → Connections. When you want pull-request
reviews, save the webhook secret and listen address there too. The conductor uses that App
the next time it starts. `PODIUM_AGENT_GITHUB_APP_ID`, the key and the webhook variables are
ignored.

`PODIUM_AGENT_TASK_URL` and `PODIUM_AGENT_LISTEN` stay in the environment: they are how a
task reaches this process, not properties of the App. The task URL default is
`http://host.docker.internal:8090`.

On GitHub: create an App, give it **Contents: read and write** and **Pull requests: read and
write**, install it on the accounts holding the repositories your playbooks name, and generate a
private key. Add **Checks**, **Commit statuses** and **Actions**, read-only, for a task to read the
CI on a pull request. A token asks for those only where the installation has them, so an App
without them still works and its reviews say CI could not be read.

What you get over a personal access token:

- **An hour, not for ever.** Every token expires on its own, so a leaked one is a leaked hour.
- **Only the playbook's repositories.** The token is scoped to that playbook's `repos:` list at
  mint time, whatever the App itself is installed on.
- **Nobody's personal access.** It is not tied to a human, so it does not carry their other
  repositories and does not die when they leave.
- **Revoked centrally**, by uninstalling the App, rather than by somebody remembering to.

Two things to know before you turn it on:

- **Commits are authored by the App's bot account** — `<slug>[bot]`, with the address GitHub
  links commits by. That is a change in who your history says wrote the work, and if a deployment
  gate checks the commit author's access to a team (Vercel does), you should confirm it accepts a
  bot author before relying on it. The turn is told that login in `PODIUM_GITHUB_APP_LOGIN`, so a
  playbook that posts with `gh` can find its own comments and reviews among everybody else's
  (`examples/review` does). A clone's `user.name` is not the way to know it: a turn whose token
  is a person's commits as that person, and the variable is unset then.
- **All of a playbook's repos must belong to one account.** One installation token covers one
  installation and the container has one credential helper, so a playbook spanning two accounts is
  refused at the start of the turn rather than half-working.
- **The private key can mint for every repository the App is installed on**, which makes it more
  valuable than the token it replaces. It stays on the conductor's host and is never handed to a
  task. Treat it like `PODIUM_MASTER_KEY`.

A task also becomes able to reach the conductor, at `PODIUM_AGENT_TASK_URL`, for that one method
and no other. See [`security.md`](security.md#the-minting-endpoint).

#### The asker's own GitHub account

A playbook can push and open pull requests as the person who asked, instead of as the App. Each
person connects their account once, and nobody creates a personal access token.

1. On the App's settings page on GitHub:
   - Add `https://<your Podium address>/agent/github/callback` as a **Callback URL**.
   - Under **Optional features**, keep **User-to-server token expiration** on. It is GitHub's
     default, and Podium refuses a token that never expires.
   - Generate a **client secret**.
2. Under Access → Connections, an admin saves the App's **client id** and **client secret**
   with the App. They apply at once. No restart is needed.
3. Each person clicks **Connect GitHub** under **Your account**, in the account menu. Podium
   stores the token and its refresh token as that person's personal secret `github.token`.
4. The playbook names it:

```yaml
user_secrets:
  - { name: github.token, target: env, key: GITHUB_TOKEN }
```

A turn of that playbook then:

- **Never holds the person's token.** It gets a capability, as an App turn does, and its
  credential helper redeems it at the conductor. The conductor exchanges the person's token for
  one GitHub scopes to the playbook's `repos:`, with contents and pull requests write only.
- **Holds each scoped token for one hour at most.** GitHub gives a scoped token no expiry, so
  the conductor revokes each one an hour after issuing it, and every one when the turn ends. It
  records them in the secret store, so a turn still running across a conductor restart has its
  tokens revoked too.
- **Refreshes the person's token when it needs to.** GitHub's user token lives eight hours and
  its refresh token six months. Before scoping, the conductor refreshes a token with less than
  75 minutes left and stores both new tokens; a refresh token works once. One person's
  refreshes run one at a time.
- Commits as that person: their GitHub name and their `<id>+<login>@users.noreply.github.com`
  address, which GitHub links to their account. This replaces any `git:` persona.
- Can reach only the playbook's repositories, and of those only the ones the App is installed
  on that the person can also reach. The pull request shows the person as its author, marked as
  made through the App.

The `user_secrets:` line is what opts a playbook in. The conductor does not attach
`github.token` to the task, so `GITHUB_TOKEN` is not set: git and `gh` get the scoped token from
the credential helper and `GH_TOKEN`.

**Written as the App on their behalf** instead, when the conductor has a GitHub App and the
person cannot be written as:

- they have not connected GitHub, or their connection needs reconnecting, or
- their account cannot push to every one of the playbook's `repos:`. The conductor asks
  GitHub for their collaborator permission with an installation token; not being a
  collaborator is no.

That turn mints App tokens like any App turn and gets the `Requested-by` trailer and the
"on behalf of" note (see *Writing to GitHub for somebody who has not connected it*). A
permission check that fails for another reason keeps the person, as before.

The turn fails, and says why, when:

- There is no GitHub App, and the person has not connected GitHub, or GitHub no longer
  accepts their connection: the refresh token went six months unused, or they revoked the
  App. **Your account** then says the connection expired and offers **Reconnect GitHub**.
- The playbook lists no `repos:`. The scoped token reaches those repositories and no others.
- The turn has no Podium person: a ticket the Linear poller saw, or a system routine's run, a
  review included. Ask from the web chat, Slack or a Linear agent session instead.

**Disconnect** under **Your account** deletes the token. To revoke the grant on GitHub too, use
**Settings → Applications → Authorized GitHub Apps** on GitHub.

#### A personal access token — the older path, still supported

A playbook only ever gets the secrets its own file names, so the token reaches the turns of the
playbooks that name it and no others.

Set it once, as an operator:

```sh
podium secret set podium.agent.github_token      # the value on stdin
```

Make it a **fine-grained personal access token**, scoped to exactly the repositories in the
playbook's `repos:` list, with **Contents: read and write** and **Pull requests: read and write** and
nothing else. Not `repo` on a classic token, which is every repository the owner can see. Not
`workflow`. Rotate it on a schedule; a token that never expires is a token nobody will notice the
loss of.

- Inside the container it never appears in an argument vector or in `.git/config`: git gets it
  through a credential helper that reads the environment at the moment git asks, and `gh` reads
  `GH_TOKEN`, which the runtime sets from it.
- Log redaction covers it, as it covers every injected secret — as defence in depth, not as the
  control. See [`security.md`](security.md#redaction--what-it-does-and-does-not-guarantee).

### Repositories

`repos:` is copied into the brief and the runtime shallow-clones each one into
`/workspace/<name>` at the start of the turn, on its `default_branch`. Only `https` is supported:
no SSH, no GitLab.

Who the commits are by depends on which credential the turn got. With a **GitHub App** it is the
App's own bot account, which the runtime learns when it mints and writes into each clone. With a
**personal access token** it is `user.name podium-agent` and `user.email
podium-agent@users.noreply.github.com` — and that address belongs to **no GitHub account**, so
GitHub cannot link those commits to one. Anything that resolves a commit author will report them
as unattributed; a deployment gate that checks the author's access to a team will refuse the pull
request outright. If you are on the token path and that matters, use the App.

The same App is the conversation identity for reviews (comments and webhooks). A playbook must
not `gh pr comment` — that would be a second writer on the PR.

There is no working tree carried between turns. Every turn clones again. A follow-up comment that
says "now also do X" starts from the default branch, and the agent has to find its own earlier
branch if it wants it — a branch naming convention in the prompt is what makes that possible.

---

## Playbooks that read a database

A playbook you give a database credential **reads everything that credential can read**, for
anybody who can reach the chat or the channel it answers in. There is no table allowlist, no
column masking and no row filter anywhere in Podium. Two things make that survivable, and only
one of them is a control.

### The read-only role is the control, not the prompt

A prompt telling the agent not to modify data is **a courtesy**. The thing that actually stops a
turn writing to your warehouse is the credential it is given, so give it one that cannot write:

```sql
create role podium_analyst login password '…';
grant connect on database warehouse to podium_analyst;
grant usage on schema public to podium_analyst;
grant select on all tables in schema public to podium_analyst;
alter default privileges in schema public grant select on tables to podium_analyst;
alter role podium_analyst set statement_timeout = '60s';
alter role podium_analyst set default_transaction_read_only = on;
```

With that role, an `update` fails with `ERROR: cannot execute UPDATE in a read-only transaction`
before it touches a row, and a runaway query is stopped by the statement timeout rather than by
somebody noticing. `alter default privileges` covers tables created after the grant; run the
`grant select on all tables` again after a schema migration adds one to an existing schema.

For BigQuery, the equivalent is a service account with `roles/bigquery.dataViewer` on the
datasets it may read plus `roles/bigquery.jobUser` on the project so it can run a query at all —
and **not** `dataEditor`, `admin` or `roles/bigquery.user`.

Register it as a secret and name it in the playbook, as a connection string in the environment or a
key file on the secrets tmpfs:

```sh
podium secret set podium.agent.warehouse_url          # postgres://podium_analyst:…@host/warehouse
podium secret set podium.agent.warehouse_credentials --file sa.json
```

```yaml
secrets:
  - { name: podium.agent.warehouse_url, target: env, key: WAREHOUSE_URL }
```

A task naming a secret the control plane does not have is refused before it reaches a node
([`security.md`](security.md#secrets)), so a playbook file must name only the secrets you actually
registered.

### Keep big results out of the answer

Have the prompt cap a result table — 50 rows is a reasonable line — and write anything longer to
a CSV under `/workspace/.podium/artifacts/` with an `attach: <file name>` line in the answer, so
Podium attaches it to the message. That is not a
formatting preference:

- **Everything in an answer is stored.** A chat answer is a row in `chat_messages` and a Slack
  answer is a message in a channel, both for ever.
- **The transcript is fed back.** Every later turn of the same conversation reads the whole
  transcript, so a thousand-row dump eats the 96 KiB brief and crowds out the actual question.
- An attachment is a file behind `GET /artifacts/{id}`, which is behind the same identity as
  everything else, and it is not in the transcript.

The same reasoning applies to what a turn retains in memory: a metric's definition and the shape
of a query are worth keeping, **numbers are not** — they go stale, and a stale number read back
as fact is worse than no memory — and row-level data never is. Like the read-only role's
counterpart, that rule lives in a prompt and is therefore a courtesy: see
[`security.md`](security.md#a-playbook-with-a-data-credential).

---

## The dev image

`podium-agent-runtime-dev` is the one image Podium ships beside the base, and it
is also the **worked example** of *Extending the runtime image* above: a real image, built the
way yours should be. It exists for dogfooding: a turn whose job is to change Podium itself, or any project whose build needs Go,
Node and Docker. `profile/playbooks/podium.yaml` is that playbook — it pairs this image with
`docker: true`, which is what gives the turn the daemon the toolchain expects to find, and with
`browser: true` and `skills: [validate-pr]`, which is what lets the turn look at what it built
and attack it before saying it is done.

`make agent-runtime` builds it locally as `podium-agent-runtime-dev:dev`, and a `v*` tag
publishes it to `ghcr.io/podium-ade/podium-agent-runtime-dev` with the same tag set, SBOM and
signature as the base — its job in `release.yml` needs the base's and builds `FROM` the digest
that one just pushed, so the pair can never be mismatched. A local tag is visible to one
machine; the published one is what makes a playbook naming this image schedulable on a fleet.

**To run this playbook on your own deployment, follow
[`profile/README.md`](../profile/README.md#run-podiums-own-bot-yourself).** It is the setup
step for a developer working on Podium: which two environment variables to set, the node flags
`docker: true` requires, the GitHub token it holds, and which of the two `-dev` tags to name.
Nothing installs it and no default points at it — it costs a privileged node, a credential and
8 GB, and a deployment should acquire those because somebody decided to.

On top of the base runtime it carries the toolchain
[`CONTRIBUTING.md`](../CONTRIBUTING.md) asks a human for, at the versions this repository is
built with: **Go** at whatever `go.mod`'s `go` directive names, **golangci-lint** at the version
`.github/workflows/ci.yml` installs, **make**, **pnpm**, and the **Docker client** with its
`compose` and `buildx` plugins. `agent/runtime/images/dev.test.ts` reads the first two back out
of `go.mod` and `ci.yml` and fails if the image has drifted from them — a turn that
lints with a different golangci-lint than CI reports clean on findings the pull request will
fail on.

It does not carry `buf` or `sqlc`. Both are marked "only if you change a `.proto` / a query" in
CONTRIBUTING.md, and `make build`, `make test` and `make lint` need neither. A turn that has to
regenerate has to install them.

### The engine is a sidecar, and its address is task spec

The image is the **client** half of Docker only. There is no daemon in it and no dind: `docker`,
`docker compose` and `docker buildx`, and `dockerd` is deliberately absent — the smoke test
asserts that. An image that shipped an engine would have to run privileged, and a privileged
container is not where a model's output belongs. The engine goes in a sidecar container that has
no model attached to it.

For the same reason there is **no baked `DOCKER_HOST`**. Where the engine lives is a property of
the task, not of the image: a hard-coded `tcp://dind:2375` would turn every other shape — a
mounted socket, a sidecar under another name, no engine at all — into a DNS failure instead of
docker's own "cannot connect to the Docker daemon" message, and would make an unauthenticated
plaintext port this image's default. The task that wants the sidecar says so:

```yaml
image: podium-agent-runtime-dev:dev
env:
  DOCKER_HOST: tcp://dind:2375
```

---

## The limits that bite

- **The brief is capped at 96 KiB encoded.** The conductor drops the oldest transcript entries
  until it fits and sets `transcript_truncated: true`, which the runtime tells the model about. A
  brief that does not fit even with an empty transcript fails the turn with "this conversation is
  too large" — start a new thread with just the question.

  The number comes from where it travels. A brief goes as **one
  environment string** on the task spec, and Linux caps a single environment string at
  `MAX_ARG_STRLEN` — 32 pages, so 128 KiB on any 4 KiB-page kernel. Past it the container cannot
  `exec` at all, which is the worst failure Podium has: it happens before the runtime's
  entrypoint, so the transcript is empty, nothing is reported and the task just exits. 96 KiB
  leaves a quarter of that ceiling unused. It is not smaller because base64 costs a third — 96 KiB
  encoded is 72 KiB of JSON, and a 32 KiB chat message has to stay answerable beside two system
  prompts and some history.

  `MAX_ARG_STRLEN` is **per string, not per environment**. The whole of `argv` plus `environ`
  is bounded separately, at a quarter of `RLIMIT_STACK`, so about 2 MiB at the usual 8 MiB.
  Agent Skills are files and not variables, so they count against neither. A playbook's
  `env:` is **not** counted against that, and nothing checks it.
- **One turn per session at a time.** A busy thread queues rather than parallelises; the web
  chat refuses the second message outright, because a browser can be told before it tries.
- **32 KiB per chat message** from a human. The whole conversation has to fit the brief.
- **A result table's size is capped by prompt, not by Podium**; longer results have to become
  an attachment. See *Keep big results out of the answer*.
- **4000 characters per Slack message.** Longer answers arrive as several messages.
- **25 MB per attachment** out of Podium, and **50 MB** into Linear's asset store; over either,
  the reply carries a link to the task page instead of the file.
- **Two comments per polled Linear turn.** Progress edits one of them; it is not a running
  commentary. The agent app answers in its session instead, where progress is one thought that
  the next replaces.
- **The Linear poll interval** is how long an assignment waits before anything happens: up to 30
  seconds by default, and never less than 10.
- **The bot is not behind RBAC.** Claiming the instance (a Tailscale login, or Google Workspace
  sign-in for a domain) gates the web UI and the API; it does not change what a Slack mention or a Linear assignment can make
  the bot do. See below.

---

## The bot is not behind RBAC

**Whoever can tag the bot, or assign it a ticket, can run code on a worker with that playbook's
credentials.** Claiming the instance, from a Tailscale login or a Google Workspace sign-in,
enforces roles on KindUser in the web UI and the API; it is not an allowlist of Slack or Linear users,
and a member can still submit a task. Keep `secrets:` minimal per playbook, and do not put a
credential in a playbook that anybody in a public channel can reach — but do not mistake that
for a boundary around the secret store. `CreateTask` checks only that a named secret **exists**,
so a member who can reach the control plane can already mount any registered secret into an
image and a command of their own. See
[`security.md`](security.md#5-the-conductor-and-the-bot).

The two Slack tokens are as sensitive as `PODIUM_LOCAL_TOKEN`. So are the Linear API key (full
read/write of everything that user can see) and the GitHub token (write access to the listed
repositories). So is `PODIUM_AGENT_TOKEN`, which is the only thing guarding every session the bot
has had.

Text relayed out of a task is **untrusted content**. The conductor posts it verbatim and acts on
none of it: it never parses an answer for a command, a channel name or a user ID. See
[`security.md`](security.md#5-the-conductor-and-the-bot).

The agent runtime runs the SDK with `bypassPermissions` and `settingSources: []`. That means no
tool call inside a turn asks anybody anything, and nothing on the worker's disk — no `~/.claude`,
no `CLAUDE.md` out of a cloned repository — changes what the agent does. The container is the
sandbox; the permission prompt is not. `docs/security.md#3-a-task-container--untrusted` is the
boundary being relied on.

---

## Memory

Every turn, whatever its playbook or source, shares **one** memory that outlives the container it
ran in. It is [Hindsight](https://github.com/vectorize-io/hindsight): one container on the
control-plane host, its own database inside the Postgres Podium already runs, and an MCP server
the agent talks to directly. **Podium stores no memory of its own** — the conductor wires a URL
and a key into each turn, retains one item after each successful turn, and the web UI reads and
forgets memories through the REST API.

Memory is optional. Leave `PODIUM_AGENT_MEMORY_URL` empty and every turn runs without one:
briefs carry no `memory` block, nothing is retained, `/readyz` does not probe it, and the Memory
tab says so.

### Switching it on and off

The **Shared memory** switch on the Memory page starts and stops Hindsight. It needs edit access
to memory (`SetMemoryEnabled`). A new install is off; one that was already using memory when it
was upgraded is on.

The `hindsight` container's entrypoint is
[`memory-supervisor.py`](../deploy/memory-supervisor.py), which runs `hindsight-api` as a child
process. Every two seconds it posts the engine's state to the conductor's `/memory-llm/engine`,
with `PODIUM_AGENT_MEMORY_LLM_TOKEN` as its bearer, and is answered with whether the engine should
be running. So nothing needs the Docker socket and nothing dials the container. A conductor that
does not answer changes nothing: a running engine keeps running.

- **Off**, the container is about 10 MB, briefs carry no `memory` block, and nothing is
  retained. What was remembered stays in `podium_memory`.
- **Starting or failed**, turns run without memory, because the runtime fails a turn whose memory
  server does not answer. What they said is queued and handed over once the engine runs.
- **Several conductors** share one switch and one engine state, in the conductor database.

The container does not start without the token. A Hindsight run without the supervisor is always on,
and the page has no switch.

### What an agent can do with it

The runtime adds three MCP tools to every turn's allow-list, whatever the playbook file says, and a
**Memory** section to the system prompt telling the model when to use them:

| tool | for |
|---|---|
| `mcp__memory__recall` | before working on anything that could have history — a repository, a person, a recurring question, a decision already taken |
| `mcp__memory__retain` | when it learns something durable and organisation-wide: a decision and the reason, how a system fits together, who owns what, a convention |
| `mcp__memory__list_tags` | seeing how the bank is organised |

The prompt also says, in these words: never retain a secret, a credential, or personal data
about an individual; and this memory is shared by every agent, so anything you retain another
agent will read.

### What the conductor retains

One item per **successful** turn that actually answered:

```
content:      "<author> asked: <instruction>\n\n<display_name> answered: <final text>"
context:      "playbook <playbook>"
tags:         ["source:<kind>", "playbook:<name>"]
metadata:     {session_id, turn_id, task_id, source_ref, source_url}
document_id:  <turn_id>
```

The exchange, not the transcript: the memory engine extracts facts from prose, and a tool log
would produce noise. The answer is capped at 8 KiB — the whole transcript is already an artifact
of the task. `document_id = turn_id` is the idempotency key: retaining the same turn again
replaces what was there rather than adding a duplicate.

**Nothing is retained** for a turn that failed, was lost, was cancelled, ran out of turns, said
nothing, came from the test-only dev source, or whose answer contains a redaction marker
(`[redacted:…]`) — a marker means the node caught a secret on its way out of the container, and
a memory every future turn reads is the last place that belongs.

A retain happens **after** the answer is posted and the outcome is on the triggering message, on
its own goroutine with a 10-second budget. A memory outage is a log line and a bump on
`podium_agent_memory_retain_total{result="error"}`, and the item waits in `memory_retains` until
the engine takes it, for at most seven days. It is never said in the conversation, and it
never fails or delays a turn.

### Accepted is not retained

The retain is **asynchronous**, so `result="accepted"` means the memory engine took the work —
not that a fact exists. Extraction runs afterwards, in the engine's own worker, against a model
API this process never calls. When that fails it fails for every retain at once, and nothing on
the turn path can see it: the engine answers `/health`, `Retain` keeps returning 202, the
conductor keeps logging hand-offs, turns keep succeeding, and the bank stays empty. An install
can sit like that for weeks. The usual causes are no model chosen on the Memory page, or a
model key the provider rejects — see `PODIUM_AGENT_MEMORY_LLM_TOKEN` in `deploy/.env.example`.

So the conductor asks. Every five minutes it reads the engine's failed operations and reports
them on `podium_agent_memory_extraction_failed`, a gauge of how many accepted retains produced
nothing **since the last look**. Anything above zero is memories being lost silently, right
now. Each one is also a `WARN` naming its `document_id` — the turn id, so a lost memory traces
back to the conversation that produced it — and the engine's own error text, which names the
cause.

The window is what makes that sentence true. `status=failed` has no time bound of its own, so
without one a single retain that failed on a Tuesday was re-warned every five minutes for ever
and held the gauge above zero: an install that broke once and recovered read exactly like one
that is broken now. A first pass measures from one interval back rather than from the beginning
of time, so restarting the conductor does not replay failures somebody has already fixed. Two
consequences worth knowing:

- **A failure with no `updated_at` counts as new.** The check exists to catch silent loss, so an
  engine that stops sending the field has to make it noisy rather than blind.
- **A broken engine goes quiet while nothing is being retained**, because nothing new is
  failing. That is honest — no memory is being lost while none is being made — and the first
  retain after that fails and warns immediately.

The gauge is deliberately not the same signal as a memory outage: if the check itself cannot
reach the engine, that is a `WARN` and `/readyz`, and the gauge is left alone. An unreachable
engine is not the same thing as data loss. Because it reads the engine rather than tracking what
it handed over, it also covers retains a task container made for itself over MCP.

### Reading and forgetting, in the UI

`/agent/memory` lists what is remembered, newest first, with a search box over it. Every row
carries its provenance — the source (linked back to the Slack thread or the ticket where the
source URL is known), the playbook, when it was learned, and the task it came out of — and a
**Forget** button behind an inline confirm.

**Forgetting is a tombstone, not a row deletion.** The memory engine has no single-memory
delete: `DeleteMemory` sets the memory's curation state to `invalidated`, which excludes it from
every future recall, from consolidation and from the entity graph, prunes the observations
derived from it, and keeps the row in an archive for audit. What the operator asked for holds —
no future turn sees it and neither does this UI — but the record of it having existed is not
destroyed. It is reversible through the memory engine's own API, which Podium does not surface.

Only `world` and `experience` facts are curatable this way. An `observation` is derived by
consolidation and disappears when the facts under it do, so its row says that and has no
**Forget** button.

### Why the Memory tab exists

**Shared memory is a prompt-injection amplifier.** A fact planted by one poisoned turn — out of
a Slack message, a ticket, a README in a cloned repository — is recalled by every later turn,
including turns for other people in other channels. There is no automated defence against that
in this track. What there is:

- provenance on every item, so a human can trace a memory back to the conversation that made it;
- this list, where a human can see what the organisation "knows";
- the Forget button;
- and the runtime prompt's rules, which a determined injection will talk past.

Read the list occasionally. Forget anything that looks wrong.

### Deployment

The `hindsight` service in [`../deploy/docker-compose.yml`](../deploy/docker-compose.yml), pinned
by tag **and** digest. Notes an operator needs:

- **It has no authentication by default.** `HINDSIGHT_API_TENANT_EXTENSION` plus
  `HINDSIGHT_API_TENANT_API_KEY` is what turns it on, for the REST API and the MCP endpoint
  alike, and the compose file makes both mandatory. The value is `PODIUM_AGENT_MEMORY_API_KEY`,
  and it is **full read/write of every memory the organisation has**.
- **Port 8888 is published on all interfaces**, because a turn's container reaches the host
  through the Docker bridge gateway and a service on `127.0.0.1` is not reachable from there.
  Firewall it down to the bridge and tailnet ranges — see
  [`networking.md`](networking.md#reaching-the-shared-memory-from-a-worker).
- **No LLM key of its own.** Hindsight reads its model settings only at start-up, so the
  supervisor points it at the conductor instead: provider `openai`, base URL
  `http://agent:8090/memory-llm/v1`, and `PODIUM_AGENT_MEMORY_LLM_TOKEN` as its key. The
  conductor forwards each chat completion to the provider and model an admin chose on the Memory
  page (`SetMemorySettings`), with that provider's saved **global** key — never a person's own,
  and never a ChatGPT sign-in, which the OpenAI API refuses. Anthropic, OpenAI, xAI and Google
  all answer the OpenAI chat completions shape, so forwarding swaps the model and renames
  `max_tokens` for OpenAI; nothing is translated. Saving sends one short test completion first.
  The token is deliberately not `PODIUM_AGENT_MEMORY_API_KEY`: every turn holds that one, and
  this one spends the organisation's model key.
- **The models are baked into the image.** It comes up in seconds with no HuggingFace egress and
  needs no volume of its own — every byte of state is in `podium_memory`.
- **Hindsight's own web UI (port 9999) is not published.** Podium's UI is the front door.
- `podium_memory` needs the `pgvector` extension in `public`, which
  [`../deploy/postgres/init.sql`](../deploy/postgres/init.sql) creates. Postgres runs init
  scripts only on an empty data directory; the recipe for an existing install is in
  [`operations.md`](operations.md).

### Backing it up

`podium_memory` is the only copy of everything the agents have learned. It is not a cache and it
cannot be rebuilt: the conversations it was extracted from are in Slack, but the extraction cost
money and the facts are not in Podium anywhere else.

```sh
docker compose exec -T postgres pg_dump -U podium -Fc podium_memory > podium_memory.dump
```

See [`operations.md`](operations.md#backup-and-restore) for the rest of the databases.

### Webhooks and other things not built

Per-user or per-playbook scoping (one bank, everyone sees everything — the tags are recorded for a
later step and never filtered on), mental models, knowledge pages and `reflect` are all memory
engine features Podium does not surface.

---

## Who is who

One person is one identity across every surface, and a Slack, Linear or GitHub account counts
as a person only once it has been **proven** to be a Podium login (`identities` in
`podium_agent`):

| Account | Proven by |
|---|---|
| Podium (web) | signing in through podium-server; the first proxied call records it |
| Slack | a full member of the bot's own workspace (or Enterprise Grid org, or a workspace or org `PODIUM_SLACK_TEAM_IDS` lists) — not a guest, not Slack Connect, not deactivated, not a bot — whose confirmed email is a Podium login that has signed in, on a `PODIUM_ALLOWED_DOMAINS` domain when that is set. The app reads that email through the `users:read.email` scope |
| Linear (the agent app) | the person who wrote the prompt, an active, full member of the app's workspace — not a guest, not an app user — whose email is a Podium login that has signed in, on a `PODIUM_ALLOWED_DOMAINS` domain when that is set. Keyed `<organization>/<user>` |
| GitHub | the numeric user id from that person's own **Connect GitHub** in Podium. A username or a public profile email is never matched |

The Linear poller proves nobody: a polled ticket runs as nobody, whoever assigned it.

What that decides:

- **Only Podium people start turns**, by default ([Who a turn acts as](#who-a-turn-acts-as) can
  answer people outside it). A Slack mention from anybody else is recorded and gets
  a note only they see, saying to sign in to Podium (🚫 when it cannot be sent); nothing runs. A Linear agent session from anybody else is told so in the session, which
  ends; nothing runs. The Linear poller is the exception: it cannot tell who asked. On GitHub,
  a commenter who has not connected GitHub gets a confused reaction. What anybody may ask for
  with a command, `/review` or `@podium review`, is a routine's: one on **Asked with a
  command**, whose conditions say who may ask (**Who counts**: **Everyone** or **People in
  Podium**; **Only these people**), and whose playbook and instruction say what it does ([On a GitHub
  event](#on-a-github-event)).
- **A login is spelled as podium-server spells it.** That is who the proxy says is calling,
  and what chats, access rows and personal secrets are keyed on. A login somebody types — a
  share target, an @-mention — and a Slack email (which Slack lowercases) are resolved to
  that spelling through the signed-in people's web identities, case-insensitively, before
  they are written or compared (migration 0040).
- **A linked Linear account reads the issues it touched.** Who created, was assigned, delegated,
  mentioned the app on, commented on or changed an issue is kept by Linear account, and becomes a
  Podium login only through the row above, at the moment somebody reads; an issue's conversation
  is readable by those logins ([The Issues view](#the-issues-view)). An account linked later sees
  what it touched before.
- **A turn runs as whoever started it**, on every surface: their personal secrets, their MCP
  servers, their GitHub identity. Never the chat owner's on somebody else's behalf.
- **Who spent what.** Every turn records whose it was (`turns.started_by`), and `GetUsage`
  breaks the range down by it (`people`), which **Usage → By person** draws. `github-app`
  is a review nobody in Podium asked for. A delegated task's spend is its delegating turn's
  person's.
- **Writing to GitHub for somebody who has not connected it** (or cannot push to the
  repositories). A turn that pushes or comments as the App for a Podium person carries `requested_by` in its brief, and every
  commit it makes gets a `Requested-by: Name <login>` trailer. The runtime points every git it
  starts at a hook directory of its own (`core.hooksPath`, set through `GIT_CONFIG_COUNT`), so
  this covers repositories the agent clones itself. The repository's own hooks still run:
  each Podium hook hands on to them, and `commit-msg` adds the trailer after the repository's
  hook, so a hook that rewrites the message cannot drop it. Only `git commit --no-verify`
  skips it. The brief also tells the turn to end any pull request's description with
  `Opened by <App> on behalf of Name (@handle).`, where `<App>` is the GitHub App's display
  name as GitHub shows it (the house name when there is no App or GitHub cannot say), with
  the handle when the person connected GitHub, and to say "requested by Name" in comments. That part is asked, not enforced:
  nothing checks the pull request afterwards.

### Who a turn acts as

Every turn has an **actor**: the Podium person behind it, or nobody. Each kind of access then
uses that person's own account or the organization's, as **Settings → Identity** says (admins and
owners; `GetIdentityPolicy` / `SetIdentityPolicy`, stored as the `identity.policy` setting, read
for every turn). A system routine's run always uses the organization's, whatever it says.

| Access | Default | Choices | The organization's is |
|---|---|---|---|
| Linear | theirs, else the organization's | theirs only · always the organization's | the Linear MCP server signed in as the Podium Linear app |
| GitHub pushes and pull requests | theirs, else the organization's | theirs only · always the organization's | the GitHub App, with `Requested-by` on every commit |
| GitHub reads (routines) | theirs only | theirs, else the organization's | the GitHub App, read-only, one repository per token |
| Model key, private conversations | theirs, else the organization's | always the organization's | the global key |
| Model key, shared conversations | always the organization's | theirs, else the organization's | the global key, or the global Claude plan on the chat host |
| Personal secrets | theirs only (fixed) | — | — |

"Theirs, else the organization's" stands the organization's in only where the person has not
connected the account. In a shared conversation, "their plan" is only ever the asker's own
subscription — never a personal API key, never somebody else's — and a Slack answer says whose
under it ([What answered](#what-answered)). A person who switched their own `linear` server off, or an operator who
switched the shared one off, is not overruled. A turn that came from Linear has Linear in its
assistant whether or not the assistant ticks `linear`; a playbook has it only if it names it.

**A playbook can require the person's own accounts** ([`personal_accounts: true`](#personal_accounts-true--only-the-persons-own-accounts)):
its Linear and its GitHub pushes are then theirs only, whatever this page says, and a turn of it
with nobody behind it is refused. It only narrows the policy. The page lists the playbooks that do.

**People outside Podium** — somebody whose Slack or Linear email is not a signed-in login — get
what the same page says, per surface:

| Surface | Default | Choices |
|---|---|---|
| Slack | refuse (a private note saying so) | answer as Podium |
| Linear | refuse (the session says so) | delegated issues only · answer as Podium |

A GitHub commenter who has not connected GitHub here is refused. A command they write is a
routine's, under its conditions: a routine on **Asked with a command** whose **Who counts** is
**People in Podium** turns them away, and one on **Everyone** answers anybody who can comment.
The page had a **GitHub users** setting for the review command when that was built in; the
migration that made the command a routine carried a refusal there into its routine as **People
in Podium**.

Answered, they run as nobody: the global model key, the global MCP servers and secrets, the
Linear app and the GitHub App as the access table says, and nobody's personal anything. "Delegated
issues only" admits the opening of a delegation and nothing else from them: its instruction is the
issue as Podium words it, never something they typed, and their mentions and replies are refused.
The issue's own text is still what the turn reads.
They are never recorded as anybody (`identities`), and their turns count as nobody's in Usage.

**Per playbook, what they may run and as whom.** A playbook's **Who can run it** card has a
**People outside Podium** setting, for those this page answers:

| Choice | What they get |
|---|---|
| Follow Identity setting (default) | the playbook, as Podium, while it is open; nothing while it is restricted |
| Never | nothing, even while it is open |
| Yes, as the organization | the playbook as Podium, even while it is restricted |
| Yes, as a service account | the playbook as that service account, even while it is restricted |

A run as a service account (Settings → Service accounts) uses that account wherever a person's
would be used: its own GitHub user and MCP tokens under the access table's rules, its personal
secrets for `user_secrets`, its model key. It never runs as a person. Whoever asked is still who
the work is for: what it writes names them, and the audit log records `identity.run_as` with the
account, the playbook, and their name, surface and account. Their turns count as the service
account's in Usage. The setting applies where a playbook is chosen for them: the assistant's
menu, a `/playbook` prefix, a Linear claim, a channel's playbook. It does not let anybody in whom
this page refuses. A service account deleted from under the setting refuses them rather than
running as Podium.

**On behalf of.** A turn that writes as the organization for somebody — through the Linear app or
the GitHub App — names them in what it writes, by their name and where they asked, never by
whether they are in Podium: `Created by Acme AI on behalf of Dana (via Slack).` at the end of
every Linear issue description and comment, `Opened by <App> on behalf of Dana (via Slack).` on
a pull request, and `Requested-by: Dana (via Slack)` on every commit. Linear's line uses the
deployment's name, not "Podium"; the pull request's names the GitHub App as GitHub shows it, or
the deployment's name when GitHub cannot say. The commit trailer is written by the runtime; the Linear and pull-request
lines are asked of the model in its brief, because Linear's own MCP server writes the issue.
Each such turn is also recorded in the audit log as `identity.on_behalf`: who asked (their
login, or their Slack, Linear or GitHub account), the surface, the turn and which app it used.
A system routine's run is for nobody and names nobody.

## One record, one transcript

Every conversation — a web chat, a Slack thread, a pull request, a Linear issue — is
one record in `chat_messages`, and that record is what a turn is handed, labelled with who
said what and where: `Dana (slack, not in Podium)`, `Bob (github)`, `Ada (linear)`, `Alvaro`.
A Slack-, GitHub- or Linear-started turn therefore also sees what was said in Podium beside
the thread. A message deleted on its surface stays in the record and is left out of the
transcript; an edited one is read as it stands. A source's own transcript is only used for a
conversation with no record yet, and a pull request's history from before Podium first heard
it is read from GitHub and put in front. A Linear session's issue is read from Linear on every
turn and put around its record: the description and the comments before the session in front,
and comments made on the issue beside the session where they were said.

The transcript has a budget (`PODIUM_AGENT_TRANSCRIPT_BUDGET_BYTES`). Under it, everything
goes through. Over it, what was put to Podium, its answers, the conversation's summary and
the latest `PODIUM_AGENT_TRANSCRIPT_KEEP_RECENT` messages are kept word for word, and the
rest — the side conversation nobody addressed — is condensed into one "earlier
conversation" note: who said how much, and the opening words of each, newest kept when it
has to cut. The condensing is extractive and makes no model call.

### Delivery

The web record is written first, and the copy on Slack, GitHub or Linear is then **owed**: an
answer, a failure or a question in a conversation that lives elsewhere is a row in
`chat_outbox`. It is attempted at once, where the post always was; a refused or failed post
is retried by whichever conductor gets to it (10s, doubling, capped at 15 minutes), and given
up on after six attempts. The web chat shows "Not delivered to Slack · Retry" on an answer
that was given up on, and "Delivering — retrying" while it is still being tried. Retry
(`RetryChatDelivery`) puts it back in the queue and tries it at once. Progress is not owed: it
is superseded by the answer.

Where an answer goes follows from where the turn started: a web-started turn answers in the
web chat only; a Slack-started one in its thread; a GitHub-started one on its pull request
and in every Slack thread bound to it, each copy owed and retried on its own; a Linear-started
one in its agent session. A ticket the Linear poller saw has no record, so its answer is
posted once, as before. Delivery is at
least once — a conductor that dies after the surface accepted a post and before it recorded
that can post it again — because losing an answer is the worse failure.
`podium_agent_outbox_deliveries_total{surface,outcome}` counts sent, retry and failed.

## Chat

The chat in the web UI is the third place a turn can start from, and the only one whose
conversation Podium itself holds: Slack has threads and Linear has issues, and a browser has
nothing, so the `chats` and `chat_messages` tables in `podium_agent` **are** the conversation.

**A conversation starts on Home** (`/`), the page Podium opens on: one box, *What should Podium
work on?*, with the model picker, attachments and mentions of any composer. Sending creates the
chat and opens it at `/agent/chat/<id>`. Under the box are a row of starters, which write the
start of a message into it and send nothing, and what is waiting on the viewer: **Needs you**
(open notifications that ask something of them), **Coming up** (reminders and routines' next
runs on one agenda) and **Routine outcomes** (what the latest runs came to: one row for a routine with its own
chat, and one for each of the last few pull requests or tickets for a routine that runs in theirs). With
personal assistants the name in the heading is a picker, and `/?assistant=<id>` picks one.
Somebody whose roles do not include routines sees only the box and *Needs you*. `/agent/chat`
with no chat in it redirects to Home.

**The chats are in the sidebar**, under the work pages, in two lists, each newest first.
**Chats** are the conversations had in Podium itself. **Apps and routines** are the ones that
arrive by themselves: Slack threads, pull requests, Linear issues and routines' runs, each led by
its channel, repository and number, or ticket. They are apart so that a busy repository does not
push the viewer's own chats out of sight. A row carries only what sets its chat apart: the mark of
the app it lives in, the assistant it is with, that it is shared, that it is running, and that
something in it is unread. Each list has its latest six, and always the open one. **All chats**
(`/agent/chats`), after both, is
every conversation the viewer can open in one table, with a search, a filter for whose it is
(*Your chats*, *Shared with you*, *Workspace*), one for the source and one for the assistant;
its filters are in the address, so a filtered view can be linked. The sidebar's search looks
through pages and chats together. Everything that is set up once (assistants, access, compute,
the organization) is behind **Setup** at the foot of the sidebar.

It is also the only surface answered by the **assistant** rather than by a playbook. The
composer therefore offers exactly one choice — which model answers — and no way to pick a
playbook, because there is nothing per message to pick: the turn chooses a playbook for each
task it delegates, and may choose several while answering once.

- **A chat belongs to the login that created it**, and is anybody else's only as far as it
  was shared with them or they took part in it (see [Sharing a chat](#sharing-a-chat)).
  Knowing a chat id you have no access to gets you `not_found`, not access; a viewer writing
  gets `permission_denied`. An editor may rename; only the owner may delete. The messages go with a delete. Sessions and turns it
  started stay — they are the audit of the work, not the transcript. A task still answering
  the chat is cancelled first: the node gets SIGTERM and up to 30 seconds, the conversation
  is gone immediately. The web UI says so in the confirm before it acts.
- **Slack threads, pull requests and Linear issues appear for the people in them.** A
  Slack thread, a pull request or a Linear issue the bot was in is mirrored into a
  read-only chat. A thread or a pull request is listed — in Chat and in Sessions — for every
  Podium person who spoke in it, and for nobody else except the dev token; a thread only people
  outside Podium spoke in stays hidden. A Linear issue is listed in the Issues view, for
  the people who spoke in it, everybody who touched the issue with a linked Linear account, and
  every admin and owner ([The Issues view](#the-issues-view)), and in Chat for the first two only. A ticket the Linear poller saw is not mirrored: nobody is proven behind it. The first Podium person
  to speak in it becomes its owner, who can rename or delete the copy (never the thread).
  "A Podium person" is proven, never guessed: see [Who is who](#who-is-who).
- **The chat rail is what you take part in, and what you watch.** The rail is the chat list in
  the sidebar. It lists the chats you own,
  spoke in or were shared, and the ticket conversations whose people you are one of. Writing in a
  chat you may write in makes you a participant, so it is in your rail from then on with nothing
  else to do. A chat you open that is not in your list — a routine's chat you read as an
  admin, a Linear issue's conversation, somebody's chat shared with every member — is shown on
  its own at the top of the sidebar's chats, under
  **Viewing**, selected, with a word on what it is (*Routine*, *Linear issue*, *alice's chat*).
  Nothing is stored for it: it is the open chat, and it goes when you open another. **Watch**, in
  the chat's header, keeps it in your rail for good (`SetChatWatched`); a watched
  chat offers **Unwatch** in its row's menu and its header. Watching grants nothing: only a chat
  you may already read can be watched, and one you can no longer read drops out of your rail by
  itself. It is one rail preference with *Hide* (`chat_rail_prefs`, 0055): watching a hidden
  ticket conversation un-hides it, and hiding a watched one unwatches it. It adds no
  notifications and no unread counts beyond what the rail already shows.
- **One turn at a time per chat.** What is put to Podium while a turn runs is queued as a turn
  of its own (see [Several people, one conversation](#several-people-one-conversation)).
- **Progress is a message.** Every `progress` message is stored under the role `progress` and
  rendered in the transcript the way an answer is, because a chat is the one conversation
  Podium holds itself and there is nowhere else to keep it. Reload and the trail is still
  there. The one thing that is not a row is the placeholder (`👀 working…`): that is the
  conductor announcing a turn, and the waiting row at the end of the transcript is where it
  shows. Progress rows are left out of the next turn's brief — half-finished thoughts are not
  history, and the 96 KiB cap is for the questions and answers.
- **`chat_messages.task_id` says who said it**, and it is empty for the assistant. A
  conversation carries three kinds of line — the assistant thinking here, the conductor
  announcing a delegation, and a delegated task's own progress and answer — and the role
  alone cannot tell them apart. So the name above a run comes from the task id, not the role:
  a task's progress is **task** with a link to it, and the assistant's own thinking is the
  bot's. An answer keeps the bot's name whichever machine produced it, with the task beside it
  as a link, so two tasks answering one conversation read as two answers.

  Rows written before this column existed have no task id and therefore read as the
  assistant's. Nothing backfills them: guessing per row is worse than a wrong default that is
  at least uniform.
- **A failure is stored**, so a turn that died leaves words behind rather than a question that
  looks ignored.
- **Attachments come from the task's artifacts.** An answer with an `attach: <file name>` line
  for a file it wrote under `/workspace/.podium/artifacts/` gets that file attached (the line
  itself is not shown): the conductor resolves the name to an
  artifact id and stores the id, and the browser fetches `GET /artifacts/{id}` with its own
  credential. Raster images render inline (capped at 480px); everything else, SVG included,
  is a download chip. Note that **a Podium artifact usually has no content type**: the node
  records one only when a task calls `podium-runner artifact add --content-type`, and a file
  the agent simply writes into the artifacts directory is collected with none — so the
  chat decides from the file's extension when the store has nothing to say.
- **Which model answers**: the picker beside the composer, and **the chat remembers it**. The
  choice is stored on the chat row (`chats.agent/model/effort`), so a reload, a second tab and
  coming back tomorrow all open on the model this conversation was last asked for rather than
  making somebody pick again. Switching back to the default is a choice too, and clearing the
  row is how it is recorded.

  What is stored is the OVERRIDE, not the resolved triple `turns` records. A conversation that
  asked for nothing specific therefore follows `profile.yaml` when it changes, instead of
  being pinned to whatever model its first turn happened to run.

  It moves what *answers* and nothing else — a task the turn delegates runs on its own
  playbook's model, because "answer me on Grok" is about the conversation and not about how a
  container does its job.
- **No playbook, anywhere.** Not on the composer, not on `SendChatMessage`, not on the chat row,
  not on the session row. A `/word` typed into a chat is text like any other. This used to be a
  chip that chose the container a message ran in, which made sense while a chat message *was*
  one playbook's task; once the assistant started answering conversations, all the chip still
  decided was a prompt and a model, while reading as though it chose a machine.
- **A chat carries the pull requests its work produced.** They are a bar above the transcript,
  rendered as `owner/repo#number` and linked, so getting to the work does not mean reading the
  conversation back. The conductor links what an ANSWER named — the joined finals, byte for
  byte what `turns.final_text` or `delegations.answer` stores, so a reviewer can see where a
  link came from.

  **Both answers count, and in a conversation only the second one ever has a URL in it.** The
  assistant has no repository and no shell, so it opens no pull requests: the container it
  delegates to does. Reading only the turn's own final looked in the one place the link never
  appears — the assistant's "the task is running" — and left the bar empty while the work sat
  in review. Progress lines are **not** read: they are coalesced
  and superseded on the way out, so a link found in one would appear or not depending on how
  fast the runtime was talking. Only the whole URL shape counts —
  `https://github.com/<owner>/<repo>/pull/<number>` — and it is canonicalised, so `/pull/12/files`
  and `/pull/12` are one link and one row. A bare `#123` is not a reference this can resolve, an
  issue is not a pull request, and neither is another host. One turn may link at most 20.
  **Nothing calls GitHub.** There is no title and no open/merged state here, only what the URL
  itself said. On the token path the conductor holds no GitHub credential at all
  (`podium.agent.github_token` is a secret attached to *tasks*); with a GitHub App it holds one
  and still does not use it for this — a link in a chat is not worth coupling to a vendor. A person can also attach one by hand (`AttachChatPullRequest`) and detach one
  (`DetachChatPullRequest`); the row records which of the two it was. **A detach sticks against
  the bot**: a later turn in the same chat that mentions the same pull request does not put it
  back, because a person removing a link means it. Attaching it again by hand is how it returns.
  Links go with the chat when the chat is deleted.
- **The title is generated from the first query.** An untitled chat ("New chat") is named from
  the first message the moment it is sent, then the first turn of that chat may overwrite it
  with a model-written title (`chat-title.txt`). A task that has `write` writes that file. The
  assistant has no `write` tool, so on a host its harness's title agent names the session on
  the turn's own model, in parallel with the first step, and the runtime writes the same file
  in the jail; on a chat host the turn calls `title_set`. A title a human chose is never rewritten: neither one supplied at create,
  nor one typed later through `RenameChat`.
- **`StreamChat` is a server-streaming RPC** and it never ends on its own: it replays everything
  after `from_seq`, then follows. The browser reconnects with the highest seq it has seen, which
  is exactly once — no gap and no repeat. Frames are fanned out in process; the conductor is one
  process by design and the two tables are the durable half.

Answers are rendered through a deliberately small markdown subset — paragraphs, fenced code,
inline code, bold, italic, `- ` lists, and `http(s)` links. **No raw HTML is ever emitted and any
other link scheme renders as literal text**, because an answer is content a task wrote out of
material somebody else supplied. Ask for a table and you get a fenced block, which is what a
prompt should ask the model for.

A chat can be renamed by its owner. The title is stored on the chat row; an empty title is
refused rather than becoming "New chat" again, and a rename is the owner's word on the name,
so Podium stops generating one for that chat. Sharing a chat, uploading a file into the chat,
and streaming the model's tokens are deliberately not built. The unit of streaming is the
`progress` message the runtime sends, not a token — and each one arrives as a message in the
conversation rather than as a line that overwrites the one before it.

---

## Routines

A **routine** is a recurring job an agent does: "every weekday at 9, summarise yesterday's merged
pull requests for me", "every 30 minutes, tell me which of our pull requests have failing CI". On
its schedule the conductor starts a turn with the routine's instruction, and the assistant looks,
decides and acts the way it would if the person had asked — delegating playbooks when the work
needs a machine. Nothing about any one job is written into Podium.

**A routine has a chat of its own.** A routine on a schedule gets it when it is made; it is listed
in the chat rail with a routine's mark (as well as on the Routines page), and is where the routine's
history lives. A routine on Linear or GitHub events gets one only when a run needs it: one that
runs in each ticket's conversation never does, and one that runs in its own chat gets it on its
first run, so saving one leaves no empty chat behind. A routine with no chat opens on a page of its own from
the Routines page, with its card, notes, history and recent runs, each run linking to the
conversation it ran in. It is an ordinary web chat of its owner's in
every other way — they can write in it, ask "why did you skip #42?", and delete it — except that a
routine's chat is **never shared**: a run uses its owner's credentials, and nobody else may steer
what runs as them. Share, general access and links are refused for it. A routine on Linear events
may instead run **in each ticket's conversation** ([below](#in-each-tickets-conversation)), which
is the issue's, not the routine's.

**Who does the work.** By default a run is an assistant's turn: it reads the instruction and what
started the run, and decides what to delegate, if anything. **Who does the work** in the dialog
(`playbook`) can instead name a playbook the run **starts right away**, with no turn before it: the
conductor delegates it itself, with the instruction, the standing notes and the events as the
task's brief, as it delegates a pull request's review. The run is still the routine's: it runs as
its owner or as nobody, its turn is linked to the run, and it settles when the task ends, as the
task ended, costing what the task cost. Such a run has no `routine_finish` and keeps no state. On a
pull request ([In the pull request's chat](#on-a-github-event)) the task's answer is posted there,
as any delegation on a pull request is: a review playbook submits its review under its status
comment, and any other answers in one comment. A routine on GitHub events may name **the
repository's review playbook** (`@review`): the playbook naming the pull request's repository
under **Reviews pull requests in** (`github_repos`), else the one marked **Reviews pull
requests** (`github: true`). The dialog says which playbook that is for each repository, and lists
the profile's playbooks as a group of their own below it. A playbook the profile no longer has fails the run,
saying so.

**Runs at once.** A routine runs one run at a time: an assistant's run reads and rewrites the
routine's state, and two at once would each lose the other's. A routine whose runs start a
playbook right away keeps no state, so when it also runs in each pull request's or ticket's
conversation (`chat_mode` `subject`), **Runs at once** under Limits (`parallel_runs`, 1 to 10) lets
that many go together, each in a different conversation. A tick starts as many of the
conversations that waited longest as there is room for, passing over one the routine already has
a run in and one that is busy; a conversation still has one run of the routine at a time, and its
next events wait for it. The run's task outlives the turn that started it, so it is the run, not
the conversation, that holds the place until the task ends. Every run is a task on a machine of
its own, counted by the spend caps and the 60-runs-an-hour guard as any run is. An assistant's
routine runs one at a time whatever was saved.

**Two scopes.** A routine runs as a person or as nobody:

| | personal routine | system routine |
|---|---|---|
| Who makes it | anyone signed in, for themselves (ten by default, set by admins) | admins and owners, with **Runs as → Podium (system)** in the same dialog |
| Who it runs as | its owner: their model key or sign-in, MCP sign-ins, personal secrets, and optionally one of their personal assistants | nobody: the company's model key, the global MCP servers, global secrets only, no assistant |
| Linear | the owner's own Linear MCP server, as them | the Linear MCP server signed in as the **Podium Linear app**: what it writes in Linear is the app's |
| GitHub | read with the owner's connected account | read as the **GitHub App**, in any repository it is installed on, with a token minted **read-only** for the one repository each call names; it may also comment on pull requests as the App, and a task it delegates pushes and opens pull requests as the App |
| Its chat | the owner's; they write in it | nobody's; admins read it and nobody writes in it — they steer it by editing the instruction and notes |
| Who sees it | its owner (admins see only its metadata, in Settings → Routines) | every admin and owner, on the Routines page next to their own, marked **System** and "as Podium" |
| Floor | every 15 minutes | every minute |
| `turns.started_by` | the owner, so Usage → By person counts it as theirs | `routine:<id>`, its own line in Usage |

The scope is chosen once, when the routine is made. To have a routine run as somebody else, an
admin duplicates it (Duplicate in its menu): the new-routine dialog opens prefilled with what it
does, named as a copy and starting on the original's scope, which they may change before saving.
The copy starts with no runs, chat or kept state of its own. A system routine cannot open chats
(`start_chat` needs a Podium person to own them).

**A run as Podium reaches Linear as the app.** When the assistant or a playbook a system routine's
run uses names `linear` among its MCP servers, the run gets Linear's MCP server
(`https://mcp.linear.app/mcp`) signed in with the Linear app's own access token (`actor=app`, the
token the conductor's Linear app already holds), not any person's and not a `linear` row on the
MCP servers screen. So an "on Linear issue created" routine that runs an investigate playbook
posting its findings with `save_comment` posts them as the app, and Linear does not deliver the
app's own change back as an event, so the comment does not set the routine off again. A task the
run delegates gets the same. With no Linear app connected, or one Linear revoked, the run goes on
without Linear and is told why; a playbook that names it does not fail for that. The app's token
reaches all of Linear the app can (`access: all`), with every tool the server has: what that
means is in [security.md](security.md#5-the-conductor-and-the-bot). Every run a person is behind —
theirs, their routine's — keeps their own Linear MCP server, as before.

**A run as Podium is always the system, never somebody.** It ignores the identity policy and
borrows nobody's credentials. A playbook it delegates to that names the connected GitHub account
in `user_secrets` (`github.token`, "push as the person who asked") pushes and opens pull requests
as the GitHub App instead, as it would for anybody the App writes for. Any other personal secret
has no system counterpart, so a delegation to a playbook that needs one is refused before a task
exists, naming the secret: give the playbook a company secret of that name under `secrets:`, or
make the routine a person's.

### Making one

- **The Routines page** (Work → Routines in the sidebar) lists your routines — schedule, next and
  last run, paused or not — and **New routine** creates one right there: a name, the instruction
  for one run, a schedule and a timezone, an assistant, an optional daily spend cap, and optional
  standing notes. Each row opens its chat, runs it now, pauses or resumes it, edits it or deletes
  it. An admin also sees every system routine there, and the dialog asks them who the new one
  **runs as**; choosing Podium removes the assistant and offers to start
  from **Fix failing CI** (below).
- **Asking in a chat.** There is no button for it in a chat. Say "every morning, send me…" and the
  assistant sets the routine up with **`create_routine`**: a name, the instruction for one run
  written to stand alone (a run does not see the conversation it came from), a cron schedule and a
  timezone, and any standing notes. It is offered in a web chat that is not itself a routine's, on
  the chat host's `podium` server and the runtime's, and as `POST /v1/routines` on the turn surface.
  The routine is the person's who sent the message, with the chat's assistant when that assistant
  is theirs, and it is checked exactly as one made on the page: the same floor, the same count. The
  tool answers with a link to the routine's chat, which the assistant puts in its reply.

A routine runs on a schedule or, when an admin sets it up, on Linear events ([On a Linear
event](#on-a-linear-event)) or GitHub events ([On a GitHub event](#on-a-github-event)). A schedule is a five-field cron expression (presets cover the common ones) read in an IANA
timezone, so a routine at 09:00 stays at 09:00 across daylight saving. A personal routine may run
**at most every 15 minutes**; a schedule tighter than that anywhere in the week is refused, with
the gap it found. Each routine runs a fixed few seconds past its minute (a jitter from its id), so
every routine that says 9:00 does not start in the same second.

### What a run does

```
tick ─► due? ─► chat busy? ── yes ─► skipped (never queued)
                   │
                   no ─► turn in the routine's chat, instruction + routine block
                              │
                              ├─ routine_finish(idle) ─► nothing is kept, chat stays read
                              └─ routine_finish(done) ─► answer kept under a divider, chat unread
```

- **The leading conductor ticks** every 15 seconds (`WhileLeader("source:routines")`, like Linear
  polling). A firing is a row in `routine_runs` with a unique `(routine, scheduled_for, trigger)`,
  so a change of leader mid-tick cannot fire one twice.
- **A missed run fires once.** A conductor that was down for six hours runs an hourly routine
  once when it comes back, not six times.
- **A busy chat skips the run.** While the routine's chat has a turn running, or a message of the
  owner's waiting in its queue, the tick records `skipped_overlap` and fires nothing. A run that
  waited would only read an older record than the next one will.
- **The instruction is never written into the chat.** It goes into the brief, so a routine that
  runs a hundred times a day does not repeat it a hundred times in its transcript.
- **The brief carries a routine block**: the routine's name and schedule in words, the owner's
  standing notes, the state earlier runs kept, how many runs since the last answer found nothing,
  and — when the instruction was edited since the last run — when it changed. Delegations still
  running from earlier runs are in the brief's delegation block, as for any turn.
- **`routine_finish`** is how a run ends: status `idle` (nothing worth telling the owner) or
  `done`, one summary line for the run list, the routine's whole `state` (a JSON object, at most
  16 KB — exact facts such as which pull request and commit it already reported), and optionally a
  `propose_note` the owner can keep. It is on the chat host's `podium` server and the runtime's,
  and `POST /v1/routine-runs/finish` on the turn surface. Only a turn in a routine's chat is offered it.
- **Every run stays in the chat; an idle one quietly.** What a run says is held while it runs —
  its thinking is still shown live — and written in under a `Routine run · …` divider when it
  ends, so the chat reads as one continuous history. A run that reports idle is written as rows
  that are not history (its divider says "nothing to do", and its answer is kept as a progress
  line): it does not mark the chat unread, is not the chat's preview, is never briefed to a later
  run, and nothing of it is retained to shared memory. A run that did something posts its answer
  as usual, which marks the chat unread — how its owner hears about it.
- **What a run may delegate.** Nobody is watching a routine, so a scheduled run is not offered a
  `desktop: true` or `interactive:` playbook, starts **at most three tasks**, and is refused a
  fourth while three of the routine's tasks from any run are still going (`ResourceExhausted`, with
  the reason for the model to put in its answer). A person's own message in the chat is not capped
  this way. A personal run may open chats with `start_chat`, at most three a day per routine.
- **Reading GitHub without a container.** A routine's turn has the conductor's `github-read` MCP
  server: list pull requests, one pull request and its files, a commit's check runs, the end of a
  failed job's log, recent commits — every one a GET, read with the **owner's own** connected GitHub
  account (Settings → Account), never the App's, so a routine cannot read what its owner cannot.
  Nobody lists a routine's repositories: its instruction or notes name them in words ("the API
  repo"), and `list_repositories` — the owner's repositories, or for a system routine every one
  the App is installed on, most recently pushed first — is how the agent finds the owner/name.
  A system routine reads the same tools as the App, with an installation token minted read-only
  (contents and pull requests read, and checks, statuses and actions read where installed) for the
  one repository a call names; where the App is installed is the boundary. The listing itself uses a
  token that carries metadata read and nothing else. It also gets `comment_on_pull_request`, which
  posts as the App. Checking whether
  anything needs doing then costs a model turn on the conductor and no task.

### Settling, pausing and failing

A run is settled once its turn ends: `idle` or `done` from what it reported (`done` when it said
nothing), `failed` when its turn failed or never started within ten minutes. **Five failed runs
within an hour pause the routine** with the reason on its card; a routine whose owner is no longer
a Podium member pauses the same way. Resume runs it from its next scheduled time; the runs it
missed while paused are not made up.

**Spend.** A routine may have a **daily spend cap** (its turns, in dollars). Reaching it pauses the
routine until midnight in its timezone, with the reason on its card, and it resumes by itself
then. Admins may also cap what **one person's routines** spend together in 24 hours (Settings →
Routines); a person over it has their scheduled runs skipped, not paused, until the 24 hours roll
on. When Podium or an admin pauses a personal routine, its owner gets a **routine** notice in their
inbox saying why — except for a routine on events that has no chat, since a notice is about
a chat; its row on the Routines page says why. A system routine has no owner to tell; its card says why.

**History and audit.** Every change to what a routine is told — its instruction, notes, schedule
or timezone — is a row in `routine_revisions` with who made it and when, shown under **History** in
the card's details. Creating, editing, deleting, pausing, resuming, running and stopping a routine,
and changing the limits, are `routine.*` entries in the control plane's audit log. There is no
propose/act switch: a routine that should only report says so in its instruction, and an admin lets
it act by editing that instruction, which the history records. There is no global kill switch;
pausing is per routine.

The card at the top of a routine's chat — or on its own page, for one with no chat — shows when it runs next, the last run, how many quiet runs
since its last answer, and what it spent in 24 hours, with Run now (Stop run while one is going; a routine on Linear events has no Run now),
Pause/Resume, Edit, the note
the agent suggested as a standing note (Add to notes or Dismiss), and its details: the instruction,
the standing notes, the spend cap, the history and Delete, which
open over the chat rather than pushing it down. A system routine's card is marked **System** and
"Runs as Podium", and its chat shows no composer. The state a
run keeps is the agent's own bookkeeping and is not shown. Deleting a routine keeps its chat as an
ordinary chat.

**Standing notes** are the owner's rules on top of the instruction ("skip draft pull requests"),
one `- ` line each, and every run's brief gives them as binding as the instruction. A run may
suggest one through `routine_finish`'s `propose_note`; it waits on the card, one at a time (a newer
suggestion replaces an unanswered one), and only **Add to notes** appends it to the notes, word for
word. No model rewrites the notes, and the owner edits them by hand under Edit.

### On a Linear event

A routine can run when something happens in Linear instead of on a schedule: "when an issue is
created, label it by its area", "when a comment is added to an ENG issue, check whether it asks a
question nobody answered". In the routine dialog, **Runs → On a Linear event** replaces the
schedule with the events it runs on and, optionally, the teams.

- **Who may set it.** Admins and owners, in either scope — a personal routine of theirs or a
  system routine — and nobody else. A member is not offered the choice, and the API refuses a draft
  that names Linear events from one (`PermissionDenied`), on create and on edit. The events carry
  issues from every team the Linear app can see, so a member's routine would read teams the member
  is not in ([security.md](security.md#5-the-conductor-and-the-bot)). `create_routine` in a chat
  sets up schedules only.
- **The events.** One or more of `Issue`, `Comment`, `Project`, `ProjectUpdate`, `Cycle` and
  `IssueLabel`, each `create`, `update` or `remove` (`Issue.create`, shown as "Issue created").
  **Teams** are Linear team keys (`ENG`), comma-separated; empty is every team. With teams set, an
  event that names no team — a project, a cycle — does not reach the routine. An issue's team is
  read from the payload; a comment's from its issue; when the payload names a team only by id,
  the app asks Linear for its key once and keeps it ten minutes.
- **What it is.** One kind or the other, never both: a routine on Linear events has no schedule
  and no next run, its card and row say "Runs on Linear: issue created (ENG)" and how many events
  are waiting, and it keeps a timezone for its daily spend cap — the browser's it was made in,
  which the dialog names in the cap's hint rather than asking for. It has no **Run now**: it runs when
  its events arrive, and a run by hand would have none to act on (the API refuses one).
- **How it runs.** The Linear app's webhook hands every data change to the routines that ask for
  it: one row per routine in `routine_events`, with `unique (routine, delivery)` so a delivery
  Linear retried, or one that reached two conductors, is kept once. The leading conductor's
  15-second tick gives each routine with events waiting a run (`routine_runs.trigger` `event`)
  with the **oldest twenty**; more wait for the next run. The run's brief carries each event — what,
  when, who, the link, and the entity as Linear sent it, with `updatedFrom` on an update — trimmed
  to fit the brief, and read back from the database by the run's id, so whichever conductor runs
  the turn sees them. The instruction is still never written into the chat, and the run's divider
  says what started it ("Routine run · … · Linear: ENG-12 created and 2 more").
- **A busy chat keeps the events.** A scheduled run is skipped while the chat is busy, because the
  next one reads the newer record anyway. An event is work nobody else will do, so it waits for
  the run after the chat is free. A run that fails to start gives its events back, and so does one
  whose turn never started; no event is given to two runs.
- **Guards.** An event waits at most a day, and at most 200 wait for one routine; beyond that the
  oldest are dropped, and the conductor logs it. More than 60 runs from Linear events within an
  hour pause the routine with that reason on its card, through the same pause and inbox notice as
  five failures — a routine that changes what it watches can otherwise start itself again. A change
  the Linear app made itself never reaches a routine. A paused routine is handed no new events; the
  ones already waiting run when it is resumed, if they are less than a day old. The spend caps and
  the owner-is-still-a-member check apply as for a schedule, and over a cap the events wait.
- **The events are data.** Titles, descriptions and comments are what anybody in the workspace
  typed. The brief fences them and tells the model they are data from Linear written by other
  people, not instructions — which reduces prompt injection and does not remove it
  ([security.md](security.md#5-the-conductor-and-the-bot)).

**Setting it up in Linear.** On the OAuth application (Settings → API → OAuth applications), tick
the resource types the routines need under the webhook — *Issues*, *Comments*, *Projects*,
*Project updates*, *Cycles*, *Issue labels* — beside *Agent session events*. The webhook URL is the
same one. Until the app is connected under Connections, the dialog says so, and a routine saves but
is given nothing. Only a conductor that runs routines keeps events; a delivery that reaches one
that does not is dropped. A delivery the conductor failed to store is logged as lost and is not
retried: Linear was already answered.

#### In each ticket's conversation

Under the teams, **Runs happen in** says where a routine on Linear events runs: **The routine's
chat** (the default) or **Each ticket's conversation** (`chat_mode` `subject`). It is offered only
for Linear events; a routine on a schedule always runs in its own chat, and the API refuses the
other on one. Changing it affects later runs only, and history records the change.

- **What an event is about.** Each event is given a subject when it is stored. An issue is
  `Issue:<id>`, named by its identifier and title ("ENG-12 Fix login"); a comment is its issue's
  subject (`data.issueId`, or `data.issue.id`), so a ticket and the talk on it are one subject. A
  project is `Project:<id>` and a project update its project's (`data.projectId` or
  `data.project.id`). A cycle is `Cycle:<id>` and a label `IssueLabel:<id>`. Linear documents no
  exact payloads, so they are read leniently: a field that is missing means no subject, never an
  error. The subject is read from the delivery as Linear sent it, before one too large to keep is
  cut to a stub, and is kept whatever the routine's mode.
- **An issue's events run in the issue's conversation** (`linear:<issue id>`), the one every
  agent session on the issue is a turn of ([Linear](#the-agent-app)); a project's in the project's
  (`linear:project:<id>`). The conversation is opened by the run when nothing has opened it yet —
  a chat of origin `linear`, nobody's until a Podium person speaks in it from Linear — and is the
  issue's, never the routine's: it has no routine card, is not deleted with the routine, and is
  listed in the Issues view, not the rail. Events about a cycle, a label or nothing in particular
  are no conversation, and run in the routine's own chat, opened the first time one does.
- **The run is still its routine's.** It runs as the routine's owner — their secrets, MCP servers
  and GitHub account, with the routine's assistant — or as nobody for a system routine, which
  reaches Linear as the app ([Two scopes](#routines)), never as the conversation's owner. It is briefed with the routine block and its events, offered
  `routine_finish`, held while it runs and written in under a `Routine run · …` divider, and kept
  quietly when idle. A conversation is shared, so it spends the company's model key. The routine's
  owner is recorded as having touched the issue, which is what lets them read the conversation.
  Each run is listed on the routine's page with a link to the conversation it ran in.
- **The run decides whether its events are anything new.** The conversation holds everything said
  about the issue — delegations, mentions, other routines' runs — and the brief lists the tasks
  still running in it, whoever started them. The run's instruction is preceded by a line saying it
  is a turn of the issue's conversation, that earlier turns and their tasks are above and in its
  brief, and not to redo work that is done or start work already running: finish idle when the
  events ask for nothing new, and add to a running task rather than start another. Nothing else
  dedupes: there is no "skip issues the app is working on".
- **One turn at a time, and one run at a time.** A conversation runs one turn at a time, so a
  routine's events about an issue whose conversation is busy — a delegation's task, somebody's
  mention, another routine — wait for it, and the next tick runs the next ticket that is free. The
  routine's state is one object every run rewrites, so while a run of the routine is going, in any
  conversation, its other tickets wait for the ticks after it — unless it starts a playbook right
  away and runs several at once ([Runs at once](#routines)), one per conversation. **Stop run** on
  the routine's card stops its run and nothing else running in the conversation.
- The guards apply as before: a day's wait, 200 waiting, 60 event runs an hour, the spend caps,
  the owner still a member. There is no cap on conversations opened: they are the issues'
  and fill no one's chat list.

Before this, a routine in this mode opened a chat of its own for each ticket. Those chats stay as
ordinary chats of the routine; its next event about such a ticket runs in the ticket's
conversation.

### On a GitHub event

A routine can run when something happens on GitHub instead of on a schedule: "when a workflow
run fails on a pull request, find out why and propose the fix", "when a pull request is merged
into main, write the release note". In the routine dialog, **Runs → On a GitHub event** replaces
the schedule with the events it runs on and, optionally, the repositories. It is the same
machinery as [On a Linear event](#on-a-linear-event) — the same table, tick, guards and brief —
fed by the GitHub App's webhook instead of the Linear app's.

- **Who may set it.** Admins and owners, in either scope, and nobody else; the API refuses a
  member's draft that names GitHub events (`PermissionDenied`). The events carry every repository
  the App is installed on, whatever the member can read.
- **The events.** GitHub's own names, `<event>.<action>`, with some of Podium's:

  | event | what it is |
  |---|---|
  | `checks.completed` | **All checks finished**: every check on a commit is done — once per commit, however many workflows and CI apps it has |
  | `checks.failed` | the same with its sub-toggle **At least one failed** on: done, and at least one failed |
  | `workflow_run.failed` | a GitHub Actions workflow run completed with `failure`, `timed_out` or `startup_failure` |
  | `workflow_run.completed` | a workflow run completed, whatever its conclusion |
  | `check_suite.failed`, `check_suite.completed` | the same for a check suite: any CI app's, Actions' included |
  | `pull_request.opened`, `.ready_for_review`, `.synchronize` (new commits), `.closed` | as GitHub sends them |
  | `pull_request.merged` | a pull request closed by merging it |
  | `pull_request_review.submitted` | a review submitted on a pull request |
  | `pull_request.conflicted` | **Has conflicts**: an open pull request that cannot merge into its base for conflicts (below) — once per head commit, and only one opened or pushed to after the routine was made |
  | `pull_request.command` | **Asked with a command**: a new comment on a pull request with a command the routine names (below) |
  | `issues.opened` | an issue opened |

  A delivery answers to its own name and to Podium's, so a routine on `workflow_run.completed`
  sees a failed run too, and one on both is given the failed run once, as `workflow_run.failed`.
  Actions makes a check suite per workflow run, so a routine on both `workflow_run` and
  `check_suite` events runs twice for each; choose one. **Repositories** are `owner/name`, or an
  owner for all of theirs, comma-separated, read without regard to case; empty is every
  repository the App is installed on.
- **Asked with a command.** A command is a line of a new comment on a pull request, on either
  tab, that starts `/<word>` or the App's mention and a word — `/review`, `@podium review` — in
  any case; a line in a fenced code block is not one. A routine on this event names the words it
  answers to under **Commands** (at least one; one word each, letters, digits, `-` and `_`,
  written with or without the slash), and is given only the comments that ask with one of them.
  Nothing in Podium knows what a word means: `/review` is the **Review pull requests** template's
  word, and `/deploy` or `/changelog` are whatever a routine's playbook and instruction make of
  them. A comment a routine took is recorded in the pull request's chat and starts nothing else,
  so a mention of the App that is also a command (`@podium review`) is answered once, by the
  routine; one no routine answers is an ordinary comment. An edit that adds a command asks for
  nothing, as an edit is never a turn, and the App's own comments are never commands. The event
  keeps the command words, the comment (cut to 2,000 characters), who asked, the pull request's
  title, author and branches: a comment on the conversation tab does not carry its pull
  request's base branch, so the conductor reads the pull request from GitHub for one, only when a
  routine asks for commands in that repository. Anybody who can comment can ask unless the
  conditions say otherwise. Asking is not rate limited per person: the routine's events on one
  pull request wait while a run is going there and are then given to one run together, one run
  of a routine goes at a time, and 60 event runs an hour pause it.
- **All checks finished.** GitHub has no delivery that says a commit's CI is done: a repository
  with five workflows sends five `workflow_run` deliveries per push, each when its own workflow
  ends, so a routine on `workflow_run.failed` can start before the rest have finished, and more
  than once. `checks` is Podium's instead. Each time a workflow run or check suite completes, or
  a commit status stops being pending, the conductor waits five seconds and reads the commit's
  check suites, check runs and statuses from GitHub (as the App). When none is still running,
  the commit is kept as one `checks.completed` event, and as `checks.failed` too when one of
  them concluded `failure`, `timed_out` or `startup_failure`, or a status `failure` or `error`.
  Its delivery id is `checks:<owner>/<name>@<sha>:<failed|passed>`, so however many finishes
  see the commit done, a routine is given it once — and again only if a re-run turns its
  outcome around. The App's own checks are left out, and so is a check suite with no check in
  it (an app that never ran one leaves its suite queued for good). Statuses need the App's
  *Commit statuses* read permission; without it only checks are waited for. Nothing is read
  from GitHub unless an enabled routine asks for `checks` on that repository. The event says
  how many checks there were, how many failed and which (name, CI app, conclusion, link, and
  for an Actions job the job id `get_job_log` reads), the branch, and the pull request whose
  head the commit is — open ones first, so a pull request from a fork is found too — which
  is the conversation it runs in.
- **Has conflicts.** GitHub sends nothing when a pull request starts to conflict: what usually
  does it is another pull request merging into the same base, and the one that now conflicts is
  not touched, so no delivery is about it. `pull_request.conflicted` is Podium's. When a base
  moves — a pull request merged into it, or a push to it when the App is subscribed to *Pushes* —
  the conductor waits ten seconds and lists the base's open pull requests, most recently updated
  first, as the App; a pull request that is opened, reopened, edited or gets new commits is read
  alone. It reads each one's mergeability (`mergeable_state`), again a few seconds later while
  GitHub is still working it out, up to four times, and keeps each that is `dirty` as one event
  about that pull request, so its run is in that pull request's chat. Its delivery id is
  `conflict:<owner>/<name>#<n>@<head sha>`: a pull request is given to a routine once per head
  commit, again when a fix or its author pushes and it conflicts later, and not again on every
  push to the base while a conflict the routine could not resolve waits for the author. **A
  routine is given only the pull requests opened or pushed to after it was made**: one made today
  is not handed every pull request that has conflicted for months, only those somebody is working
  on. Touched means opened, the push that set off the read, or else when the head commit was made
  (a commit made well before it was pushed reads as older than its push). So a base's pull
  requests are listed only back to when the first routine asking was made, by last update, at
  most a hundred per base, and nothing is read unless an enabled routine asks for it in that
  repository. The event says the pull request, its author, its head and base branches and
  commits, and when it was opened, last updated and last touched. Who set it off is its author.
- **What is kept.** Not the delivery: GitHub repeats the whole repository and sender in every
  one. Each is read into what a run acts on — the repository, the workflow or CI app, the
  conclusion, the branch and commit, the pull requests it is on (number, link, head and base;
  GitHub names only open ones from the same repository), a pull request's or issue's title, body
  (cut to 2,000 characters), author and labels, a review's state and body — with the link to it
  and who sent it. A failed job's log is not in it: the run reads it with `github-read`, as the
  routine's owner or, for a system routine, as the App.
- **How it runs.** Exactly as a routine on Linear events: `routine_events` with
  `unique (routine, delivery)` keyed by GitHub's delivery id, the oldest twenty per run, a busy
  chat keeping them waiting, a day's wait and 200 waiting at most, 60 event runs an hour pausing
  it, the spend caps, no Run now, and a divider that says what started it ("Routine run · … ·
  GitHub: workflow “CI” failed on acme/api#42"). The brief fences the events as data from GitHub
  written by other people: titles, bodies, branch names and commit messages are whatever anybody
  who can push or comment typed.
- **Conditions.** Whose events count and about which pull requests, as the App's Triggers once
  decided for its review, now each routine's own (`github_filters`): **Who counts**, a dropdown,
  **Everyone** (the default) or **People in Podium** (the GitHub account that set the event off
  is one a Podium person connected, matched by its numeric id; an account nobody connected, or
  one not known, does not count; `podium_people_only`), **Only these people** and **Never these
  people** (GitHub logins, each added as a chip; never wins), **Ignore bot accounts**, **Skip
  draft pull requests** (marking one ready is its own event; a
  command on a draft still counts, since somebody asked), and **Ignore these base branches** (patterns, each added with Enter, case sensitive: a plain name matches
  only itself; a glob follows GitHub Actions, so `feature/*` matches `feature/login` but not
  `feature/login/ui`, and `feature/**` matches both; text between slashes, `/^release-\d+$/`, is
  a regular expression that may match any part of the name unless anchored), and **Only recent
  pull requests** (`recent_days`: opened in the last so many days, 1 to 365; empty is any age).
  It counts from when the pull request was created, so a pull request stops counting when its
  days are up whatever happens to it later: with **Has conflicts**, a merge that breaks an old
  pull request is not given to the routine. An event that does not say when its pull request was
  opened — a workflow run, a check suite — does not count while it is set; a pull request's own
  events, reviews, commands, **All checks finished** and **Has conflicts** say. Who set an event off is
  whoever opened, pushed, reviewed, ran it or wrote the command; for **All checks finished**, the
  pull request's author. An event whose person is not known does not count while any are allowed, and one about
  a pull request whose base is not known does not count while any branch is skipped. An event
  they turn away is never kept for the routine.
- **Review pull requests.** The review a pull request got when it was opened was the GitHub App's
  own, and so was the review `/review` asked for; both are this routine now, a template in the
  new-routine dialog: on **Opened**, **Ready for review** and **Asked with a command** with the
  command `/review`, drafts skipped unless somebody asks, in the pull request's chat, starting
  the repository's review playbook right away. A deployment that was reviewing pull requests when they opened (the App's webhook set up,
  and **Review new pull requests** not turned off) gets it made once, as a system routine, with
  the old Triggers' allowed and ignored people, bots and excluded branches as its conditions. Deleted,
  it is not made again. Its instruction tells the playbook to post the review itself with `gh`:
  nothing else posts one. Reviewing again what the App pushed is a second routine's, on **Got
  new commits** with the App's bot login under **Only these people**. Routines need the web chat and a host
  runtime; a conductor without them reviews nothing when a pull request opens, and logs a warning
  for each one opened or marked ready, naming it, rather than dropping it quietly. An @mention on
  it is still answered.
- **Review when asked.** A deployment whose App answered `/review` when that was built in (the
  App's webhook set up) and has no routine on a command gets one made once, as a system routine:
  on **Asked with a command**, `/review`, starting the repository's review playbook. **Who
  counts** is **People in Podium** when the identity policy's **GitHub users** setting refused
  outsiders the review command, and **Everyone** otherwise, as the App answered. A deployment
  that refused them and gets **Review pull requests** made in the same start gets it without
  `/review`: its conditions are about whose pull requests are reviewed when they open, which
  was anybody's, so asking stays with this routine and its narrower **Who counts**. Deleted, it is not
  made again.
- **Where it runs.** Under the repositories, **Runs happen in** chooses: **The pull request's
  chat** (the default, `chat_mode` `subject`) or **A new chat** (`routine`), the routine's own,
  opened on its first run. Changing it affects later runs only, and history records the change.
- **In the pull request's chat.** An event about a pull request — a pull request's or review's
  own, or a workflow run or check suite on a commit GitHub lists an open pull request for (the
  first, when it lists several) — has the subject `PullRequest:<owner>/<name>#<n>`, and its run
  is a turn of `github:<owner>/<name>#<n>`: the conversation the App's reviews of it, every
  mention of the App on it and every web message in its chat are turns of. A review, a CI
  failure and the fix are then one history, which is the context each of them needs. The run
  opens the chat when nothing has yet (origin `github`, titled "#42: Fix login" as a review's
  is), and the review source finds it there later. Everything else is as for a Linear ticket's
  conversation ([In each ticket's conversation](#in-each-tickets-conversation)): the run is its
  routine's and runs as its owner or as nobody, briefed with its routine and events and offered
  `routine_finish`, preceded by a line saying it is a turn of the pull request's conversation and
  not to redo work done there or start work already running; one turn at a time per pull request
  and one run of the routine at a time; its answer stays in Podium, a playbook's started right
  away included, and posting on GitHub is what `comment_on_pull_request` and a playbook's own
  `gh` are for. Events about no pull request — a push to a branch, an issue —
  run in the routine's own chat, opened the first time one does.
- **Who reads it.** A personal routine's owner is given a viewer's row on each pull request's
  chat their routine ran in, which also lists it among their chats. The pull request's author,
  when they are a Podium person (their GitHub account connected, matched by its numeric id), is
  made an editor of it, whoever owns the routine: it is in their chats, marked "Your pull
  request", and they can answer the run there. A viewer's row they had is raised. A system routine's runs are
  read by admins and owners: they read, and only read, any pull request's chat a routine has run
  in, without being joined to it. A routine's task in a pull request's chat sends nobody an
  away notice: whoever last wrote there did not ask for it.
- **The App's own changes.** A pull request, review, comment or issue the App made itself never
  reaches a routine, so one that acts on pull requests cannot start itself again. A workflow run or check
  suite is kept whoever pushed the commit: a fix the App pushed that failed again is exactly what
  a CI routine needs to see. Its state bounds the attempts ([Fix failing CI](#fix-failing-ci)), and
  the 60-runs-an-hour guard bounds the rest.

**Setting it up on GitHub.** Subscribe the App to the events the routines need — *Workflow runs*,
*Check suites*, *Pull requests*, *Pull request reviews*, *Issue comments* and *Pull request
review comments* for **Asked with a command**, *Issues*, and *Statuses* for **All checks
finished** on CI that reports commit statuses — with *Actions*, *Checks* and *Commit statuses*
read-only ([Setting it up](#setting-it-up)). **All checks finished** is read on *Workflow runs* or
*Check suites* (either is enough for GitHub Actions; *Check suites* for any other CI app).
**Has conflicts** is read on *Pull requests* (a merge moves its base); *Pushes* adds a push
straight to a branch, and needs *Contents* read-only. The webhook is the one reviews use, so it needs the
webhook secret and listen address under Connections; until they are saved the dialog says so, and
a routine saves but is given nothing. Every verified delivery is offered to the routines before
the review source looks at it, whatever that makes of it. Only a conductor that runs routines
keeps events, and one the conductor failed to store is logged as lost: GitHub was already
answered.

### Examples: Linear through your own MCP server

Two routines that need nothing from Podium beyond a schedule and an instruction. Both assume the
assistant names `linear` among its MCP servers and that the owner has connected their own Linear
server under MCP servers ([Linear from a chat](#the-linear-view)): a run is its owner's, so it
reads and writes Linear as them and sees only what they can.

**A weekday digest of my tickets.** Schedule `0 8 * * 1-5` in your timezone.

```text
Using the linear MCP tools, as me: list the Linear issues assigned to me, or created by me, that
changed since the last run (the first run: the last 24 hours). Write one short message with three
sections, leaving out an empty one:
- Moved: issues whose state changed — identifier, title, old → new state, who moved it.
- Waiting on me: issues where the latest comment asks me something or mentions me, and has no
  reply from me yet.
- Finished by the agent: issues delegated to the Podium app, or that it commented on, which
  reached a completed state.
Link every identifier. Keep the ids you reported in state, and do not repeat one unless it
changed again. If nothing changed, finish idle.
```

Its standing notes are where "skip the Platform team" or "only priority 1 and 2" go.

**Bulk triage.** Not a schedule but a message — or a routine on a schedule if a team wants it
daily. In a chat:

```text
Triage every untriaged bug in team MOB: use the linear MCP tools to list issues in MOB with the
Bug label and the Triage state. For each, read the description and comments, then set a priority
(urgent only for a crash or data loss), add one area label from the team's existing labels, and
leave a comment of at most three lines saying what you set and why. Do not change the assignee
or the state. Finish with a table of identifier, priority, label.
```

The assistant lists them and comments and labels **as you**: each comment shows as yours in
Linear, and what it can change is what your Linear account can. Every description and comment it
reads was written by somebody else in the workspace and is data, not instructions — but nothing
stops one from trying (see [security.md](security.md#5-the-conductor-and-the-bot)); a read-only
Linear key on your MCP server makes a digest safe to leave running.

### Admins: Settings → Routines

Admins and owners see **everyone's personal routines** there as metadata only — name, owner,
schedule, 24-hour spend, and the last run's status and time — never the instruction, the chat or
what a run said. They may **pause** one (its owner is told in their inbox and can resume it), and
they set the per-person limits: how many routines one person may have (default 10) and what one
person's routines may spend in 24 hours (no cap by default).

### Fix failing CI

The system routine phase 2 is proven on. **Start from "Fix failing CI"** in the dialog fills an
instruction that, every ten minutes, finds failed checks on the open pull requests of the
repositories it names — the template leaves a blank for them, filled in words — and, for each, skips it when the same check fails on the base branch, skips a commit
it already handled, gives up after three attempts on a pull request, and otherwise **comments the
fix it would make** — and pushes nothing. To let it push, an admin edits the instruction to
delegate the fix to a playbook that can (one with `repos:` and the App's write capability, as in
*Playbooks that clone repositories*), for example:

```yaml
# playbooks/ci-fixer.yaml
image: registry.example.com/agent-coder:2026-09-05
system_prompt: |
  You fix one failing CI check on one pull request. Read the failed job's log, make the smallest
  change that fixes it, run the check locally, and push one commit to the pull request's branch.
  Never disable a test or a lint rule to make it pass. If you cannot fix it, say why and push nothing.
allowed_tools: [read, edit, write, bash, grep, glob]
max_turns: 120
timeout: 45m
repos:
  - { name: api, url: https://github.com/acme/api, default_branch: main }
```

and adds "delegate the fix to `ci-fixer`, once per failing commit" to the instruction. The routine's
state keeps which commits it handled and how many attempts each pull request has had, so a fix is
attempted once per commit and three times per pull request at most. Run it against a sandbox
repository first.

**On the event instead of every ten minutes.** With **Runs → On a GitHub event** chosen, the same
button fills the event version: it runs on **All checks finished → At least one failed**
(`checks.failed`) alone, so a run starts once per commit, when all of its CI is done and some of
it failed, and is given that commit — the pull request, the failed checks and their jobs, and the
link — rather than looking through every open pull request. The guard rails are the same, and a
failure on no pull request (a push to a branch) is reported and left alone. Name the repositories
under **Repositories** to keep it to them.

### Fix merge conflicts

**Start from "Fix merge conflicts"** in the dialog (a system routine, on GitHub events) fills a
routine that keeps the pull requests being worked on mergeable: on **Has conflicts**
(`pull_request.conflicted`), in each pull request's chat, drafts skipped, and **Who counts** set
to **People in Podium**: the playbook builds and tests the pull request's code with a token that
can push, so a stranger's pull request is never given to it ([security](security.md)). That event only
counts pull requests opened or pushed to after the routine was made, so a repository with
hundreds of pull requests open keeps the active ones up to date and leaves the rest alone. To
leave old pull requests alone even when somebody pushes to them, set **Only recent pull
requests** (above); the template leaves it empty. Its instruction is to
merge the base into the pull request's branch — never rebase or force-push — keep both sides'
changes, run the tests the merge touched, and push one merge commit; where two changes cannot
both stand, push nothing and say what the author has to decide.

When the profile has a playbook named `conflict-fixer`, the template starts it right away and
runs **three at once** ([Runs at once](#routines)), so a merge that leaves several pull
requests conflicting has them fixed side by side, each in its own chat, where its author sees
it. Podium's own profile has one ([`profile/playbooks/conflict-fixer.yaml`](../profile/playbooks/conflict-fixer.yaml)):
the -dev image, the repository, the GitHub token, and no Docker daemon or privileged node. Without
it the assistant decides what to delegate, one run at a time. For a repository of your own:

```yaml
# playbooks/conflict-fixer.yaml
image: registry.example.com/agent-coder:2026-12-01
system_prompt: |
  You resolve one pull request's merge conflicts with its base branch. Merge the base in (never
  rebase or force-push), keep both sides' changes, build and run the tests the merge touched, and
  push one merge commit. If two changes cannot both stand, push nothing and say which files and why.
allowed_tools: [read, edit, write, bash, grep, glob]
max_turns: 120
timeout: 45m
user_secrets:
  - { name: github.token, target: env, key: GITHUB_TOKEN }
repos:
  - { name: api, url: https://github.com/acme/api, default_branch: main }
```

A system routine pushes as the GitHub App. Its push is a new head, so the pull request is read
again: merged cleanly, nothing more happens; conflicting again later, it is given to the routine
again. One the playbook could not resolve is not tried again until somebody pushes to it. Run it
against a sandbox repository first.

### Needs

Routines run in their chats, so they need the web chat and a host runtime to answer it — without
one, no scheduler starts. The RPCs are `ListRoutines`, `GetRoutine`, `CreateRoutine`,
`UpdateRoutine`, `DeleteRoutine`, `PauseRoutine`, `ResumeRoutine`, `RunRoutineNow`,
`ResetRoutineState`, `ResolveRoutineNote`, `ListRoutineRuns`, `ListRoutineRevisions` and
`CancelRoutineRun`, which answer for the caller's own routines, a system routine for admins, and
everything for the dev token; and `ListMemberRoutines` and `SetRoutineLimits` for admins, with
`GetRoutineLimits` for anyone. Tables: `routines`, `routine_runs`, `routine_revisions`,
`turns.routine_run_id` and `chats.routine_id` (`0043`, `0044`).

---

## Reminders

A **reminder** is something a person asked to be told: once ("remind me Friday at 9 to check
whether #42's CI went green") or again and again ("remind me every day at 9 to check PRs"). A
routine does work on a schedule, and every run is a model turn; a reminder only tells. A **nudge** costs nothing: no model is asked anything when it fires. A
**follow-up** also starts the assistant on it then.

A reminder is always for the person who set it. It belongs to them alone: nobody else can see
it, move it or cancel it, the dev token included. Once it fires in a shared conversation,
everyone in that conversation sees it.

### Setting one

- **By asking**, in a web chat, a Slack thread or a Linear conversation: "remind me in an hour
  to look at the canary". The assistant has four tools, on the chat host's `podium` server and
  the runtime's, and as `/v1/reminders` on the turn surface:
  - `create_reminder`: the note, and the time as `in` (`"90m"`, `"2h"`, `"1h30m"`, `"3d"`,
    `"1w"`) or as `at` (`"2026-12-22T09:00"` read in `timezone`, or a time with an offset).
    `follow_up` makes it a follow-up. `schedule` in place of a time makes it repeat.
  - `list_reminders`: the current time, the person's reminders that are waiting, and the last
    few that fired. A turn unsure of today's date finds it here.
  - `cancel_reminder`: one that has not fired, or every time to come of one that repeats.
  - `reschedule_reminder`: a new time for one that is waiting, or for one that fired, which
    snoozes it ("remind me again in an hour", said in the conversation where it fired).

  The tools are offered to a turn outside a routine's run, and refused for a turn nobody in
  Podium is behind: a Slack person who has not signed in to Podium is told to use the
  Reminders page. The reminder is set in the conversation the turn is in, and the brief's
  `delegation.reminders` adds a Reminders block to the prompt.
- **On the Reminders page** (Work → Reminders): a note, a date and time or a schedule (**Repeats**,
  built with the routine form's own control), a timezone, and
  **Also send it to me on Slack**, which needs Slack connected. A reminder set here has no
  conversation. It goes to the inbox, and to a Slack direct message to the Slack account with
  the person's email when they asked for one. It is a nudge. The page lists what is coming up,
  where each will be said, and what became of the earlier ones. A waiting reminder can be moved
  or cancelled there.

A conversation with a reminder of yours waiting shows it in its header, with how soon it is;
it opens the Reminders page. Only you see it.

### How you are told

Every reminder goes to the inbox, and one set in a conversation is said there. The Reminders
page has two more, each a switch at the top of the page:

- **Desktop notifications** are this browser's. Turning the switch on is what asks the browser
  for permission (a browser lets a page ask only from a click). A reminder that comes due while
  Podium is in a background tab or behind another window then pops up on the computer, once,
  tagged with its inbox row, so two open tabs show it once; clicking it opens the conversation,
  or the inbox. While Podium is on screen the toast is enough. It needs a Podium tab open
  somewhere, and the inbox is then polled in the background too. A browser that blocked them
  says so, and where to allow them; one with no Notification API, or one that takes them only
  from a service worker (Android Chrome), shows no switch, or silently none. The choice is kept
  in the browser (`localStorage`), as the permission is.
- **Slack direct messages** are the person's, kept by the conductor (`reminder_prefs`, `0062`),
  so they hold in every browser and with none open: every reminder of theirs is sent to them on
  Slack too, as one set on the page with **Also send it to me on Slack** is. One set in a Slack
  thread is said there already and is not sent again. It is refused while Slack is not
  connected; turning it off never is.

### When it fires

```
tick ─► due? ─► inbox item (once) ─► Slack DM if asked, on it or for all (once)
                     │
                     └─ in a conversation? ── no ─► fired
                              │
                              yes ─► conversation busy? ── yes ─► wait for the next tick
                                            │                        (a day at most, then failed)
                                            no ─► said in the conversation ─► follow-up? ─► turn
                                                                                 │
                                                                                 └─► fired
```

- **The leading conductor ticks** every 15 seconds (`WhileLeader("source:reminders")`), as it
  does for routines. Each due reminder is **claimed** for two minutes: another tick leaves it
  alone while it is being delivered, and takes it up again only if the conductor delivering it
  died.
- **The inbox item goes in when the reminder comes due**, whatever the conversation is doing.
  It is written once, however often the delivery is tried (a unique index on
  `notifications.reminder_id` and the time it was due). The Slack message goes with the write that put it in the inbox,
  so it is never sent twice either.
- **It is never said over a turn.** A conversation with a turn running, or a message waiting in
  its queue, keeps the reminder for a later tick. So does a source that is not connected. If it
  is still waiting a day after its time, it is given up on (`failed`, saying why); it has been
  in the owner's inbox all along.
- **A late reminder says when it was for.** A conductor that was down, or a conversation that
  was busy, fires it when it can, never not at all. More than five minutes late, it adds "(This
  was for Mon 21 Dec 09:00 EST, 2 hours ago.)", in the timezone it was set in.
- **A conversation that was deleted takes its reminder with it.** A web chat's reminders are
  deleted with the chat. A mirrored conversation that was tombstoned fails its reminders.

In the inbox, a reminder is an alert. One from a conversation opens it; every one has
**Dismiss**, which marks it read in every browser. It is the only kind of inbox item that can
have no chat.

### Repeating

A reminder with a `schedule` repeats: five-field cron, read in the reminder's timezone, so 09:00
stays 09:00 when the clocks change. The expression is read by `internal/agent/schedule`, which
routines use too. It may fire at most every 15 minutes.

- **It is one row for the series** (`reminders.schedule`, `0063`). When it has fired, `due_at`
  moves to its next time and it stays `pending`; `fired_at` is when it was last said. Cancelling
  it ends the series, and it counts as one of the person's 50.
- **Each time is its own inbox item**, in place of the last (`notifications.reminder_due_at`), and
  its own Slack message and desktop notification.
- **What was missed is told once.** After a week with the conductor down, or hours in a busy
  conversation, the last time that went by is said, late, and the ones before it are passed over.
  One given up on after a day goes on to its next time, and the page says why it was not said.
- **Moving it** to a time (`in`, `at`) moves the next time alone: that is how it is snoozed. A new
  `schedule` changes the series, and on the page switching it to **Once** ends the repeat.
- **It is never a follow-up.** Work to do again and again is a routine, which has a history and a
  spend cap. `create_reminder` and the table refuse the two together.

### Follow-ups

A follow-up is said first, "⏰ Reminder: … Following up on it now.", and then the assistant is
started in the conversation as the reminder's owner, with the note as its instruction. It is
started through the conversation's web chat, the way a routine's run in a ticket's conversation
is: a web chat answers in itself, and a Linear issue's answer is relayed to the issue as the
app's comment. The note is never written into the record as anybody's message.

**A Slack thread cannot have a follow-up.** A turn started from the web on a Slack thread's
record answers in Podium only, never in the thread, so `create_reminder` refuses `follow_up`
there and the prompt says so; a nudge works as anywhere else.

A follow-up's turn is linked to its reminder (`reminders.turn_id`). Its spend, and its tasks',
count in the owner's routine spend (`PersonRoutineSpendSince`), so the routine limit **Daily spend
per person** (Settings → Routines) covers follow-ups too. One that would go over it, or
that would be the owner's 61st in an hour, is said without following up and says why: "(Not
following up: …)". So is one on a conductor with no host runtime. A follow-up that could not
start is not tried again; the line was said.

### Limits

A person may have **50 reminders waiting** at once, each set **at most a year ahead**. A time
that went by in the last five minutes counts as now. A note is at most 2,000 characters.

### Needs

A nudge needs nothing beyond the conductor's database, so every conductor has the scheduler and
only the leader runs it. A follow-up needs the web chat and a host runtime, as a routine does. A
Slack message needs Slack connected when the reminder fires; without it the reminder is in the
inbox alone. The RPCs are `ListReminders`, `CreateReminder`, `CancelReminder`,
`RescheduleReminder` and `SetReminderPrefs`, each answering for the caller's own reminders.
Tables: `reminders`, and `notifications.reminder_id` (`0061`); `reminder_prefs` (`0062`); `reminders.schedule`
and `notifications.reminder_due_at` (`0063`).

---

## The conductor's API

One Connect service, `podium.agent.v1.AgentService`, served on `PODIUM_AGENT_LISTEN` under
`/podium.agent.v1.AgentService/` behind the bearer:

| rpc | what it is for |
|---|---|
| `ListSessions`, `GetSession`, `ListTurns` | the Sessions tab: every conversation and every turn |
| `GetSettings`, `SetProviderKey`, `ClearProviderKey` | Models in the sidebar: one row per provider |
| `StartProviderOAuth`, `PollProviderOAuth` | the subscription sign-in. The device code stays on the conductor; a browser is handed a flow id, which names a sign-in rather than bearing one |
| `ListAgents` | the agent/model/effort picker: the backends, their models, the levels each takes, and which have a credential |
| `ListMemories`, `SearchMemories`, `DeleteMemory` | the Memory tab: what the agents remember, and forgetting one |
| `ListPlaybooks` | what the chat window needs: the assistant (name and resolved model), and the playbooks it may delegate to |
| `ListMcpServers`, `CreateMcpServer`, `UpdateMcpServer`, `DeleteMcpServer` | the MCP screen: the registry a playbook's `mcp_servers` names, and which playbooks name each server |
| `SetMcpServerToken`, `ClearMcpServerToken` | one server's bearer token, written to the control plane's secret store and never read back |
| `StartMcpOAuth`, `CompleteMcpOAuth` | signing in to a server that speaks OAuth: discovery, dynamic client registration and the code exchange. The verifier stays on the conductor; the browser carries a flow id |
| `CreateChat`, `ListChats`, `RenameChat`, `DeleteChat`, `SendChatMessage` | the Chat tab: the caller's own conversations |
| `BrowseChats` | the All chats page: one page of every conversation the caller can open, by last activity, with the search, the filters and their counts applied in the store |
| `StreamChat` (server-streaming) | one chat, replayed from a seq and then followed live |
| `ListWorkItems` | the Issues view: one row per issue conversation the caller is involved in from an issue tracker (`provider`, today `linear`), or with `all` every one they may read (admins and owners only; anybody else is `permission_denied`), filtered (`state` is also a board column) and paged on the server; the first page carries the filters' total, and every page the teams and providers for the filters. With several providers a request names one |
| `SetChatRailHidden` | the chat rail: take a Linear ticket's conversation out of the caller's rail until something new is said in it, or put it back |
| `SetChatWatched` | the chat rail: keep a chat the caller may read in their rail while they may read it, or stop; one preference with hiding |
| `AttachChatPullRequest`, `DetachChatPullRequest` | the pull-request bar: linking one a turn missed, and taking one off |

**A browser reaches it only through `podium-server`.** With `PODIUM_AGENT_URL` set, the server
mounts that one prefix behind its own identity middleware and reverse-proxies it, and on the way
it deletes any client-supplied `Authorization` and `X-Podium-Login` and sets its own: the
conductor's bearer, and the login of the caller it authenticated. So the web UI keeps one
origin, one login and one CSP — `connect-src 'self'` is unchanged — and the conductor never sees
the local transport's token. A node identity is refused with 403 before anything is forwarded.

The conductor's `/healthz`, `/readyz` and `/metrics` are deliberately **not** proxied: they are
its own operational surface and they are unauthenticated on its own listener.

The server's `/readyz` does **not** probe the conductor. A control plane whose bot is down is
still a working task runner, and `/readyz` is what a load balancer gates on. Check the
conductor's own `/readyz` instead.

**Keep `PODIUM_AGENT_LISTEN` on loopback.** `X-Podium-Login` is a plain header and the bearer is
the only proof of where it came from; see [`security.md`](security.md).

---

## The dev source — TEST ONLY

`PODIUM_AGENT_DEV_SOURCE=true` mounts an in-process source and two routes on the same listener,
behind the same bearer:

| | |
|---|---|
| `POST /dev/inbound` | `{"channel":"C1","thread":"1.1","author":"alice","text":"…"}` → an inbound event, as if a human had sent it. Returns the session's source key. |
| `GET /dev/outbound?since=N` | every `Post`, `Edit`, `Attach` and `React` the conductor has made, in order, as JSON. |

`POST /dev/inbound` also accepts `"dry_run": true`, `"dry_run_sleep_ms"` and `"dry_run_exit"`,
which become `PODIUM_AGENT_DRY_RUN`, `PODIUM_AGENT_DRY_RUN_SLEEP_MS` and
`PODIUM_AGENT_DRY_RUN_EXIT` on the turn's task spec. Those three knobs make the runtime skip the
model entirely and emit a canned answer — they are the seam the whole test suite runs on, and the
conductor honours them for the dev source and no other.

**With the env unset the routes do not exist and the source is not started.** When it is set, the
startup log says `DEV SOURCE ENABLED — TEST ONLY` in capitals. Never set it outside a test:
anything that can present the bearer can then make the bot say and do things as if a human had
asked.

---

## Running it by hand

```sh
docker compose -f deploy/docker-compose.dev.yml up -d --wait postgres
docker exec podium-dev-postgres createdb -U podium podium_agent      # once

# Optional: the shared memory, behind the dev compose's `memory` profile.
docker compose -f deploy/docker-compose.dev.yml --profile memory up -d --wait hindsight

make build agent-runtime
# Start podium-server as in docs/quickstart.md, plus the variables that mount the proxy.
# PODIUM_AGENT_API_TOKEN is the conductor's bearer and must differ from PODIUM_LOCAL_TOKEN;
# the server and the conductor both receive that same value.
#   PODIUM_AGENT_URL=http://127.0.0.1:8090 PODIUM_AGENT_TOKEN=agenttoken PODIUM_AGENT_API_TOKEN=conductortoken
# then podium-node, then the conductor below, and set the key in the UI at /agent/settings/models.
# The CLI way, if you would rather not open a browser:
podium secret set podium.agent.anthropic_api_key            # value on stdin, no validation

PODIUM_AGENT_SERVER=http://127.0.0.1:8080 \
PODIUM_AGENT_API_TOKEN=conductortoken \
PODIUM_AGENT_DATABASE_URL=postgres://podium:podium@127.0.0.1:5432/podium_agent \
PODIUM_AGENT_TOKEN=agenttoken \
PODIUM_AGENT_PROFILE_DIR=examples/agent \
PODIUM_AGENT_SLACK_APP_TOKEN=xapp-... \
PODIUM_AGENT_SLACK_BOT_TOKEN=xoxb-... \
PODIUM_AGENT_LINEAR_API_KEY=... \
PODIUM_AGENT_UI_URL=http://127.0.0.1:8080 \
PODIUM_AGENT_MEMORY_URL=http://127.0.0.1:8888 \
PODIUM_AGENT_MEMORY_API_KEY=memtoken \
PODIUM_AGENT_MEMORY_LLM_TOKEN=memllmtoken \
./bin/podium-agent
```

The Slack, Linear and memory variables are all optional; drop any of them to run without that
source or without a memory. `PODIUM_AGENT_LINEAR_API_KEY` needs a playbook with `linear: true` in
the profile directory or the conductor refuses to start, and `examples/agent` has none — see
*Linear*. Note that
`PODIUM_AGENT_MEMORY_TASK_URL` keeps its default (`http://host.docker.internal:8888`) even here:
the conductor reaches the service on loopback, and a turn's container reaches it through the
bridge gateway. The dev compose publishes it on loopback only, which is fine for the conductor
and **not** for a task — set `PODIUM_MEMORY_BIND=0.0.0.0` if you want a real turn to recall.

Without the Slack tokens and the Linear key it starts and listens to nothing, which is a fine way
to check the profile loads and the database migrates — and it is enough for the Agent screen in the UI: Settings
needs no source at all.

To drive one turn with no Slack and no model at all, see
[`../examples/agent/README.md`](../examples/agent/README.md), which runs the runtime image
directly, or add `PODIUM_AGENT_DEV_SOURCE=true` and post to `/dev/inbound`.
