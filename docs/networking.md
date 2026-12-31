# Networking

Podium's control plane is reached three ways:

| | Wire | Who the caller is | Use when |
|---|---|---|---|
| **`local`** | HTTP on loopback | nobody. One shared token | one machine |
| **`tailnet`** | HTTPS on a MagicDNS name | a Tailscale identity, from `WhoIs` | workers on your tailnet |
| **host network** | HTTP on this machine's interfaces | nobody. The same shared token | you already have a network — WireGuard, a corporate VPN, a LAN |

The tailnet transport is the one with no public address, no login page and no API token. The
server joins your Tailscale network as a device, serves HTTPS on its MagicDNS name, and asks
Tailscale who is on the other end of every connection. Workers dial out and never listen. That
path is documented below.

Host network is the other way to reach a worker on another machine. It does **not** add a
tunnel: the stack uses this machine's routing table, so whatever already gets a packet here
(a `wg0` address, a VPN hostname, a LAN IP) is how clients and workers dial. A VPN does not
name the caller, so authentication stays the local transport's shared token unless Google
Workspace sign-in is configured (`PODIUM_GOOGLE_OAUTH_CLIENT_ID`): then humans sign in as
themselves and the first Workspace user claims the instance for that domain. On the tailnet
transport Tailscale names each person, and the first one to open the web UI claims the
instance and becomes its owner; roles apply to everybody from then on. Nodes still
present the token. See
[Host network: bring your own routing](#host-network-bring-your-own-routing).

`local.CheckListen` still refuses any listen address that is not unambiguously loopback, unless
`PODIUM_LOCAL_ALLOW_UNSAFE_LISTEN` is on. That waiver has two sanctioned uses: a **container**,
where loopback is the container's own and the published port is the boundary, and a
**host-network deployment**, where the boundary is a network you already trust. A TCP relay in
front of the loopback listener (`socat`, an SSH forward, a proxy) is the same exposure by
another route and is not a substitute for either.

## The two keys, which are not the same thing

This is the single most common source of confusion, so it comes first.

| | **Tailscale auth key** | **Podium enrollment token** |
|---|---|---|
| What it is | A Tailscale credential that lets a process join your tailnet as a device | A Podium credential that lets a daemon become a specific node |
| Who issues it | You, in the Tailscale admin console | Your control plane: `podium node enroll-token` |
| Looks like | `tskey-auth-…` | 43 URL-safe base64 characters |
| Reusable? | **Yes** — one key enrolls your whole fleet | **No** — single use, and expires in 1h by default |
| Where it goes | `TS_AUTHKEY` (server), `PODIUM_NODE_TS_AUTHKEY` (node) | `PODIUM_NODE_ENROLL_TOKEN` |
| Read when | First run only; after that the state directory is the identity | First run only; after that `identity.json` is the identity |
| Podium sees it? | Never stores it, never logs it | Stores only its SHA-256 |

They authenticate different layers and both are required for a new worker. The Tailscale key gets
the process onto the network and gives it the `tag:podium-node` tag; the enrollment token tells
Podium *which* node this is and what labels it has. Neither substitutes for the other:

- Right key, no token → the daemon joins the tailnet, then stops with
  `no identity … and no enrollment token`.
- Right token, no key → the daemon never reaches the tailnet at all, and says so.
- Right token, key that is not tagged → the server answers `this device is not tagged as a
  Podium node`.

## What you must create in the Tailscale admin console

1. **Enable MagicDNS** — Admin console → **DNS**. Without it there is no name to put in a
   certificate.
2. **Enable HTTPS Certificates** — Admin console → **DNS** → *HTTPS Certificates*. Podium fails
   to start with a message linking to
   [the Tailscale HTTPS docs](https://tailscale.com/kb/1153/enabling-https) if this is off.
3. **Define the tags** — Admin console → **Access Controls**. Start from
   [`deploy/tailscale-acl.example.json`](../deploy/tailscale-acl.example.json).
4. **Mint two auth keys** — Admin console → **Settings** → **Keys** → *Generate auth key*. Both
   must be **Reusable** and **Pre-approved**; if your tailnet has device approval on, a key that
   is not pre-approved leaves the process hanging until a human clicks Approve.
   - one tagged `tag:podium-server` → the control plane's `TS_AUTHKEY`
   - one tagged `tag:podium-node` → every worker's `PODIUM_NODE_TS_AUTHKEY`

Auth keys expire (90 days by default). They are only read on a device's *first* run, so an
expired key does not disconnect anything that is already running — it only stops you adding new
workers. Mint a fresh one when that happens.

### Device key expiry is a different clock, and it is the one that takes a node offline

Each **device** also has its own key expiry, shown per device in the admin console and separate
from the auth key's. Unlike an auth key, this one *does* drop a running device off the tailnet.
There is no Podium error for it: the control plane just becomes unreachable, or a worker goes
`unreachable` and then `offline`, with nothing in either log saying why.

**A long-lived control plane and its workers want *Disable key expiry* on each device.** Do it
when you add them, not after.

The server warns about its own device only: `/readyz` turns 503 once its key is within 30 days
(`internal/transport/tailnet/server.go`). A worker's `/readyz` tracks only the control-plane
stream (`internal/node/health.go`), so a worker's key lapsing looks exactly like a network
outage. Watch the dates in the admin console.

## The ACL

[`deploy/tailscale-acl.example.json`](../deploy/tailscale-acl.example.json) is the policy from
the design, ready to paste. In one line: workers may reach the server on 443, people may reach
the server on 443, and **nothing grants server → node or node → node**.

That last part is the point. Podium's design has no server-initiated connection to a worker: the
node holds one outbound bidirectional stream and the server answers on it. The ACL turns that
from a property of the code into a property of the network, so a bug in Podium cannot reach a
worker either.

Verify it by hand after applying:

```sh
# From the machine running the server. This must FAIL.
tailscale ping podiumbot1

# From a worker. This must SUCCEED.
tailscale ping podium
curl -sf https://podium.<tailnet>.ts.net/healthz
```

The example policy also carries `tests`, which the admin console evaluates before it lets you
save — so a policy edit that accidentally opens server → node is rejected at the source.

> **This policy has never been applied intact, and its guarantee has never been enforced.** The
> tailnet Podium ran on already had a blanket allow-all rule, which made the `tests` block fail.
> The block was **dropped rather than the rule narrowed**, so nothing at the network layer has
> ever stopped a control plane dialling a worker. Identity and enrollment are proved; this part
> is still a design statement.
>
> Keep the `tests` block and narrow whatever conflicts with it. A `tests` block you had to delete
> to save has told you something.

## Identity: WhoIs replaces login

Every connection into the control plane arrives from a WireGuard peer that Tailscale can name.
The server calls `WhoIs(remoteAddr)` once per request and decides:

| WhoIs says | Podium concludes | On failure |
|---|---|---|
| device carries `tag:podium-node` | a worker (`Kind: node`), bound to that device's stable ID | — |
| device carries `tag:podium-server` | refused: control planes do not call control planes | **403** |
| device carries some other tag | refused | **403** |
| device is untagged and has a login name | a person (`Kind: user`), login recorded in `users` | — |
| nothing usable | — | **401** |

Consequences worth spelling out:

- **The web UI has no login step.** Open `https://podium.<tailnet>.ts.net` and the header already
  shows your name. The UI probes `IdentityService.WhoAmI` before deciding whether to ask for
  anything; over the tailnet that call succeeds with no credential, so the prompt never appears.
- **The CLI needs no token.** `podium --server https://podium.<tailnet>.ts.net nodes` works as
  it stands. `--token` still exists and is for the local transport only.
- **`requested_by` on a task is the real person's login**, because that is who Tailscale said
  submitted it.
- **A tagged device never counts as its owner.** Tailscale reports the tag owner's profile for a
  tagged device; treating that as a human login would let any tagged machine act as whoever
  created its tag. Podium checks tags first, and a tagged device that is not a Podium node is a
  403 rather than a fallback to the user path.

The first time a login is seen it is written to the `users` table (`login`, `display_name`,
`roles`, `first_seen_at`). There is no password column and never will be: `users` exists to hang
roles off later, not to authenticate anybody.

**How much of this has been observed.** Proved on a real tailnet: `WhoAmI` over HTTPS with no
bearer token returns a login and `IDENTITY_KIND_USER`, the UI header fills in with no prompt,
and a `tag:podium-node` device enrolled and ran work. Not proved: a **second identity** — one
login has ever authenticated, so `users` has never held two rows and the three refusal rows
above exist only in tests — and **device approval**, which is off on that tailnet.

### Knobs

| Variable | Default | Meaning |
|---|---|---|
| `PODIUM_TS_REQUIRED_NODE_TAG` | `tag:podium-node` | Which tag makes a device a worker |
| `PODIUM_TS_ALLOW_UNTAGGED_NODES` | `false` | Let an *untagged* device enroll as a node |

`PODIUM_TS_ALLOW_UNTAGGED_NODES` is an escape hatch for a tailnet that has no ACL tags yet. With
it on, the ACL tag stops being the network-level proof that a caller is an authorised worker, and
only the enrollment token stands between the tailnet and a running container. The server logs a
loud warning at startup whenever it is on. Only `1`, `true`, `t` (and their case variants) turn
it on — a knob that weakens authentication should not enable itself because someone wrote `yes`.

## Enrollment, and what binds a node to a machine

```
operator:  podium node enroll-token --label linux/amd64   -> single-use token
worker:    Enroll{token, hostname, arch, …}               -> {node_id, node_key}
worker:    Hello{node_id, node_key}                        (every reconnect, forever)
```

Three things are checked, in this order:

1. **The device tag.** `Enroll` requires `Kind: node`, i.e. a device carrying
   `tag:podium-node`. An untagged device is refused (unless the escape hatch above is on).
2. **A rate limit.** Five `Enroll` attempts per minute per remote IP, applied before the token is
   even looked at, so an unlimited endpoint is not an unlimited guessing run at a 32-byte token.
3. **The enrollment token.** Single use, enforced by the database rather than by a
   read-then-write, so eight concurrent redemptions produce exactly one winner.

The node's Tailscale **stable device ID** is recorded on the `nodes` row at enrollment
(`nodes.ts_stable_id`), and every later `Hello` must arrive from the same device. This is what
makes a copied `identity.json` useless: the node key is a bearer credential, so without the
binding whoever holds the file owns the node. A mismatch is refused with

```
node node_01j… is bound to another Tailscale device; if this machine really
replaces it, run `podium node rekey node_01j…` and reconnect
```

`podium node rekey NODE_ID` clears the binding. The node keeps its ID, labels and history, and
the next `Hello` binds it to whatever device it arrives from. Between the rekey and that
reconnect the node key alone is enough, so rekey immediately before moving a worker, not as a
matter of routine. A node that enrolled over the local transport has no binding and picks one up on
its first tailnet connection.

## Host network: bring your own routing

Use this when the machines already share a network Podium did not create. Typical cases:

- a WireGuard mesh you already run
- a corporate VPN that puts workers and the control plane on the same overlay
- a LAN you trust, for a worktree or a lab that should not join a tailnet

Podium does not add a tunnel, does not issue certificates, and does not name the caller. The
shared token is the whole of authentication, and the wire is plain HTTP — the VPN's encryption,
if any, is what is between the machines. Anyone who can route to the listen address and holds
the token can submit tasks (which is code as root on every worker), read secrets, and administer
nodes. Bind a VPN or LAN address, never a public one.

This is **not** `PODIUM_TRANSPORT=host`. That value borrows the machine's `tailscaled` and is
documented under [tsnet or host mode](#tsnet-or-host-mode). Host-network deployments run
`PODIUM_TRANSPORT=local`.

### Compose, on Linux

```sh
podium-server init --dir deploy --transport host
# fill PODIUM_SERVER in .env — this host's address on your network,
# for example http://10.8.0.2:8080
docker compose -f docker-compose.host.yml up -d --wait
```

`docker-compose.host.yml` puts the server, the conductor and a co-located worker in the
host's network namespace (`network_mode: host`), so they inherit this machine's routing table
instead of Docker's bridge NAT. Postgres and the object store stay on the compose network and
publish only on loopback; the host-networked server reaches them at `127.0.0.1`.

It fails closed on credentials, like the tailnet file: there is no default token.

Linux Engine. Docker Desktop's "host networking" is not the same feature — containers do not
get the Mac's VPN addresses. On a Mac, run the binaries:

### Host binaries, including a worktree

```sh
# in deploy/.env, from `init --transport host` or by hand:
PODIUM_TRANSPORT=local
PODIUM_LOCAL_LISTEN=0.0.0.0:8080
PODIUM_LOCAL_ALLOW_UNSAFE_LISTEN=true
PODIUM_SERVER=http://<this-host-on-your-network>:8080
PODIUM_LOCAL_TOKEN=…

docker compose -f deploy/docker-compose.dev.yml up -d --wait postgres
make stack-up
```

Host binaries already use this machine's routes, which is why a worktree can talk to a
deployment over WireGuard without embedding a Tailscale device. `run-host.sh` will not
invent `PODIUM_SERVER` from `0.0.0.0:8080` — that is a bind address, not a URL.

A remote worker is the local transport pointed at that URL:

```sh
PODIUM_NODE_SERVER=http://<control-plane-on-your-network>:8080
PODIUM_NODE_TRANSPORT=local
PODIUM_NODE_LOCAL_TOKEN=<the same token>
PODIUM_NODE_ENROLL_TOKEN=<from `podium node enroll-token`>
```

`install-node.sh` already selects `local` for an `http://` `PODIUM_SERVER`.

## tsnet or host mode

This is how Podium joins a **tailnet**, not the host-network deployment above.
`PODIUM_TRANSPORT=host` still talks to `tailscaled` and still uses WhoIs. For WireGuard or a
corporate VPN, stay on `PODIUM_TRANSPORT=local` and [host network](#host-network-bring-your-own-routing).

Podium can join the tailnet two ways. `PODIUM_TRANSPORT` (server) and `transport:` (node) choose.

### `tailnet` — embedded device (tsnet), the default and the tested path

Each **process** is its own Tailscale device with its own identity and its own tags. The host
does not need `tailscaled` installed, and containers work exactly like bare metal.

This is why the host machine's own Tailscale tags do not matter: `podium-server` and
`podium-node` take their tags from the auth key each one uses, not from the machine they run on.
An untagged laptop can run a `tag:podium-server` control plane.

| | Server | Node |
|---|---|---|
| Device name | `PODIUM_TS_HOSTNAME` (default `podium`) | `PODIUM_NODE_TS_HOSTNAME`, else `podium-node-<short hostname>` |
| State | `PODIUM_TS_STATE_DIR` (default `/var/lib/podium/tsnet`) | `<data_dir>/ts` |
| Listens | 443 (HTTPS) and 80 (redirect), **inside the tailnet only** | **nothing** |

**The state directory must persist.** It holds the device's node key. Lose it and the process
registers as a brand new device on the next start: the MagicDNS name drifts to `podium-1`,
`podium-2`, … and the admin console fills with ghosts. In Docker that means a named volume, which
is what `deploy/docker-compose.tailnet.yml` does.

### `host` — borrow the machine's `tailscaled`

`PODIUM_TRANSPORT=host` / `transport: host` uses the machine's existing `tailscaled` through its
local API instead of embedding a device: same identity model, same `WhoIs`, one fewer device in
the admin console. The server binds the machine's own tailnet IP on 443 and gets its certificate
from `tailscaled`.

Two caveats. The machine's own device must carry `tag:podium-server` (or `tag:podium-node` for a
worker), because there is no separate device to tag. And 443 is a privileged port, so the server
needs root or `CAP_NET_BIND_SERVICE`.

> **Host mode is unverified.** It is implemented and it compiles, but it has not been run against
> a real `tailscaled`. Use `tailnet` unless you have a specific reason not to.

## Reaching the shared memory from a worker

The agents' shared memory ([`agent.md`](agent.md#memory)) runs beside the control plane and is
the one thing in Podium a **task container** has to reach over the network. There are two URLs
because there are two vantage points, and they are almost never the same string:

| variable | who reads it | typical value |
|---|---|---|
| `PODIUM_AGENT_MEMORY_URL` | the conductor | `http://hindsight:8888` in compose, `http://127.0.0.1:8888` for a binary |
| `PODIUM_AGENT_MEMORY_TASK_URL` | goes into every turn's brief | `http://host.docker.internal:8888` |

`PODIUM_MEMORY_BIND` and `PODIUM_MEMORY_PORT` decide where the compose files publish it, and
the files deliberately disagree:

| | `PODIUM_MEMORY_BIND` default | `PODIUM_AGENT_MEMORY_API_KEY` default |
|---|---|---|
| `docker-compose.yml` | `127.0.0.1` | `podium` |
| `docker-compose.tailnet.yml`, `docker-compose.host.yml` | `0.0.0.0` | none — Hindsight refuses to start |

That is one trade made twice. The single-machine file ships a default API key so that
`docker compose up` needs no configuration, and closes the port to compensate: a default
credential does not belong on an interface anything else can reach. The tailnet file has to
publish widely, because the workers are elsewhere, so it refuses to start until you supply a
real key.

**Same host, and this is the part that catches people.** Every task container is created with
`host.docker.internal` mapped to the engine's bridge gateway — Docker Desktop provides the name
anyway; a native Linux engine needs the mapping, which the node adds — so a turn reaches the
host without knowing its address. But **the loopback default is not reachable that way on a
native Linux engine**: a service bound to `127.0.0.1` is out of reach through the bridge
gateway, and only Docker Desktop's proxying hides it ([below](#reaching-the-control-plane-from-a-task)
has the same trap from the other side). So the moment agent turns run as *tasks* rather than as
host turns, even on one machine, you have to widen it and set a real key together:

```sh
PODIUM_MEMORY_BIND=172.17.0.1                                  # the bridge gateway
PODIUM_AGENT_MEMORY_API_KEY=…                                  # not the default
```

It works on a Mac and fails on a Linux worker otherwise, which is the worst shape a
misconfiguration can have.

**Workers on other machines.** `host.docker.internal` then points at the *worker's* host, where
there is no memory service. The task URL has to be an address every node's containers can route
to, and on a tailnet that is the control plane's tailnet IP:

```sh
PODIUM_MEMORY_BIND=100.x.y.z                                   # the control plane's tailnet IP
PODIUM_AGENT_MEMORY_TASK_URL=http://100.x.y.z:8888
```

A tailnet IP rather than the MagicDNS name, because a task container does not use the host's
resolver. Then add the rule to the ACL:

```json
{ "action": "accept", "src": ["tag:podium-node"], "dst": ["tag:podium-server:8888"] }
```

That is a **widening**: it is the first rule in
[`deploy/tailscale-acl.example.json`](../deploy/tailscale-acl.example.json)'s shape that lets a
worker reach the control plane on anything but 443, and what it grants is full read/write of
every memory the organisation has, to anything running on a worker. The example policy does not
include it; add it deliberately, and read
[`security.md`](security.md#5-the-conductor-and-the-bot) first.

**Neither.** Leave `PODIUM_AGENT_MEMORY_URL` empty. Turns then run with no memory at all, which
is a supported configuration and costs nothing but recall.

## Reaching the control plane from a task

A task that has to *use* Podium — drive a browser over the UI, read the server's own database —
reaches it the same way any other tailnet client does, and the shared-memory table above is not
the shape to copy. Two addresses, and the first one surprises people:

| target | from the task container | from a sidecar |
|---|---|---|
| the control plane, over the tailnet | `https://<host>.<suffix>.ts.net` | same |
| a port published on the node's own host | `host.docker.internal:<port>` | not reachable |

**The tailnet name works, and so does the tailnet IP.** The container inherits the host's
routes, so a task on a tailnet node routes to `100.x.y.z` without being a tailnet device
itself, and the MagicDNS name resolves in *public* DNS once the tailnet has HTTPS certificates
enabled. A browser sidecar gets this too — it is on the same bridge — which is what makes a
live-stack UI test from a task possible at all. The confinement here is the ACL
([above](#the-acl)), not the network: to a Tailscale ACL the traffic is the *node* talking, so
whatever `tag:podium-node` may reach, every task on that node may reach.

**`host.docker.internal` is the task container only.** The node adds that mapping to a task and
deliberately not to its sidecars ([`security.md`](security.md#3-a-task-container--untrusted)),
so a browser sidecar cannot open a port that is only published on the node's host — point it at
the tailnet address instead. And on a native Linux engine a service bound to `127.0.0.1` is out
of reach through the bridge gateway even from the task; Docker Desktop proxies it, which makes
this the kind of difference that works on a Mac and fails on a worker.

## Previews

A task that [exposes](task-spec.md#expose) ports stays up after its command, and people reach
it at a `100.x` address of its own. That address belongs to a **preview device**: a Tailscale
device a node runs beside its own, `pv-<host>-<n>`, tagged `tag:podium-preview`
([node-setup.md](node-setup.md#previews)). The node's own device still listens for nothing.

| | |
|---|---|
| Who may connect | the ACL: `autogroup:member → tag:podium-preview:*` in the example policy |
| Who is let in | WhoIs, on every connection: a person is, a tagged device is not |
| What a preview device may reach | nothing — no grant names it as a source |
| Where it forwards | the task's gateway, over the node's loopback |

A slot is lent to one preview at a time and kept afterwards, so its address and its name are
stable. That is deliberate: a device per preview would be registered and removed every time,
and the address a person bookmarked would point at nothing.

Previews are plain HTTP over WireGuard for now. A slot also has a MagicDNS name and could carry a
certificate for it; that is the path to HTTPS, and it is not built yet.

## Desktops

A [desktop playbook](agent.md#desktop-true)'s task streams a desktop — a virtual display, XFCE
and a Chromium the agent drives — that a person watches and takes over in the chat, and a terminal in its workspace beside it.
The stream is
[voxl](https://github.com/tembo/voxl): H.264 over **one WebSocket**, which is what reaches a cloud
sandbox through its provider's HTTPS proxy and through a tunnel like Cloudflare's; the terminal
is [ttyd](https://github.com/tsl0922/ttyd), the same shape. podium-server is the only way in to
either: it serves them on an origin of its own, `PODIUM_DESKTOP_URL`.

```
browser ──HTTPS──► podium-desktop.example.com ──► podium-server ──► the task's "desktop" or
                                                                     "terminal" port
         (the UI frames it)                       (the same process  (Modal: its proxy + a connect
                                                   as the UI, by Host) token the server mints)
```

**An origin of its own, served by the same server.** The desktop's page is voxl's JavaScript. On
the UI's origin it could call Podium's API as the person watching, so it gets another one, and
the server tells the two apart by `Host`: on the desktop host it answers `/t/<task>/<token>/` and
nothing else, and on any other host it never answers that. The UI's CSP allows framing exactly
that origin (`frame-src`). The setting refuses the UI's own origin.

**Signed in by the link.** The chat's desktop panel calls `TaskService.CreateDesktopTicket`, a
member's call like `GetTask`, for a running desktop task. It returns two links, the desktop's
and the terminal's; each names the task, its port and the person, is signed by this process with a key that is not stored anywhere, and expires after
12 hours; every request it makes is checked again against the task, which must still be running.
It is a path, not a cookie, because a cookie would have to cross from the UI's site into a frame
on another, and third-party cookie blocking refuses that. A server restart ends every link; the
panel asks for a new one.

**How the server reaches the desktop:**

| The task's preview is | The server |
|---|---|
| `via: sandbox` (Modal, boat) | builds the provider from the Sandboxes screen's configuration and asks it for the port's endpoint, credentials included — Modal's URL needs a connect token, which the preview URL does not carry |
| `via: lan` | connects to the preview's address |
| `via: tailnet` | refuses: a preview device turns tagged callers away, and the server is one |

**The terminal's socket is piped as it is**, once the server has checked it comes from the
terminal's own page on the desktop origin. ttyd runs one tmux session, so viewers share a shell.

**One viewer resizes.** voxl fits the desktop to the viewer's window, and two viewers of
different sizes would take turns resizing it for ever. The server reads the client's side of
the socket and passes a resize only from the newest viewer; the others watch letterboxed, and
when the newest leaves, the one before it gets control back at its own size.

**Setting it up behind Cloudflare.** Cloudflare's free certificate covers one level of
subdomain (`*.example.com`), so use `podium-desktop.example.com`, not
`desktop.podium.example.com`. Add it to the same tunnel as the UI, pointing at the same
service, and set `PODIUM_DESKTOP_URL=https://podium-desktop.example.com`. WebSockets are on by
default; voxl pings every client twice a second, so Cloudflare's idle timeout never fires.
Browsers decode the stream only on an HTTPS page or on localhost: locally,
`PODIUM_DESKTOP_URL=http://desktop.localhost:8080` needs no DNS.

## Why there is no public ingress

Nothing in Podium needs a public address:

- Workers **dial out**. A worker behind NAT, on a home connection, in a coffee shop, with every
  inbound port closed, works unchanged. `ss -ltnp` on a worker shows nothing listening but the
  metrics port on loopback.
- The control plane listens **only inside the tailnet**, on its own device's 443. There is no
  host port to firewall.
- People reach it because they are on the tailnet, not because it is on the internet.

GitHub App webhooks land on **a second listener** on `podium-agent` (the listen address
saved with the App under Access → Connections), muxed to `POST /webhooks/github` only,
HMAC-verified.
Tailscale Funnel or a tunnel points at that address and nowhere else — so exposing a webhook
never exposes the API or the UI. A Linear agent app saved on the same screen lands on
`POST /webhooks/linear`, signed with its own secret, on the listen address saved with it. That
address may be the GitHub App's: the conductor then binds it once and serves both paths on it,
and the tunnel needs no second route. What a delivery runs needs no route of its own: an issue
delegated to the app is a task, which a worker runs as it runs any task, and an @mention is
answered by the assistant on the conductor's own host, which reaches out to workers only for what
it delegates. Slack is still Socket Mode (zero ingress). Linear without a saved app is polled
with a personal API key, dialling out.

## Architecture: the daemon binary and the task image are different questions

**The control plane and its workers do not have to share an architecture.** A darwin/arm64 server
drives linux/amd64 workers perfectly well; only the wire is shared. **linux/amd64 is the expected
default for workers.**

Check the target, then copy the matching binary:

```sh
uname -m            # x86_64 -> GOARCH=amd64 ; aarch64 -> GOARCH=arm64
```

```sh
make dist-node GOOS=linux GOARCH=amd64      # -> bin/podium-node-linux-amd64, bin/podium-linux-amd64
make dist-node GOOS=linux GOARCH=arm64      # -> bin/podium-node-linux-arm64, bin/podium-linux-arm64
make dist-node-all                          # both
```

These are static (`CGO_ENABLED=0`) and run on any glibc or musl Linux. The matrix matches
`.goreleaser.yaml`, which builds the same set for releases.

**A task container's image architecture is a separate matter.** A task running `alpine:3` on a
linux/amd64 node pulls the amd64 image; on an arm64 node, the arm64 one. Multi-arch images make
that invisible, but an image pinned to one architecture — or one you built yourself — only works
on matching nodes. That is exactly what labels are for: label your workers `linux/amd64` and put
`labels: [linux/amd64]` in specs that need it, and the scheduler will only place them there.

## Placement and storage — read before you deploy

- **Postgres is not disposable.** Every task, event and log chunk lives there. Put it on real
  storage with real backups, not on the same disposable machine as a worker.
- **A worker's `data_dir` and image cache are I/O heavy.** Local disk, never a network share.
  `identity.json` (the node key) and `ts/` (the Tailscale device) both live there and are both
  credentials: `0600`, never in a git repository, never copied between machines. The device
  binding above will refuse a copied `identity.json`, but do not rely on that as your only
  control.
- **The server's tsnet state directory is a credential too**, and must persist. See above.
  Under both compose files it is the `server-state` volume, which also holds the master key the
  `init` service generates — so that one volume is two unrecoverable credentials, and
  `docker compose down -v` destroys both.
- **A node host is root-equivalent to whoever can submit tasks.** The daemon needs the Docker
  socket, and a task is an arbitrary container. Run workers on machines that do nothing else.

## Troubleshooting

Work from the bottom of the stack up. Almost every report of "the node will not connect" is one
of four things: HTTPS is off, the key is not tagged, the key is not pre-approved, or the state
directory is not persisting.

```sh
# 1. Is this machine on the tailnet at all, and what is the MagicDNS suffix?
tailscale status --json | grep -i magicdnssuffix

# 2. Does the control plane's name resolve, and does anything answer?
curl -sS -o /dev/null -w '%{http_code}\n' https://podium.<tailnet>.ts.net/healthz

# 3. What does the control plane think this caller is? There is no `podium whoami`; the web
#    UI's header shows it (it calls IdentityService.WhoAmI), and the server logs it.
podium --server https://podium.<tailnet>.ts.net nodes    # 200 = it named you, 401/403 = it did not

# 4. The node's own view.
curl -sS http://127.0.0.1:9091/readyz
journalctl -u podium-node -n 50
```

`/healthz` needs no credential under either transport, so a 200 there and a 401/403 on an RPC
separates "cannot reach it" from "not allowed".

**Reading a status code:**

| | |
|---|---|
| connection refused / DNS failure | not a Podium problem. MagicDNS, the ACL, or the server is not running |
| **401** with `WWW-Authenticate: Bearer` | the transport does not know who you are. Under `local`: no token or a wrong one. Under `tailnet`: WhoIs returned nothing, which usually means the request did not arrive over the tailnet at all |
| **403**, no challenge | it knows who you are and says no. A tagged device that is not `tag:podium-node`, or the control plane's own device calling itself |
| 200 on `/healthz`, 401 on everything else | the server is up and the credential is the problem |

| Symptom | Cause and fix |
|---|---|
| `HTTPS certificates are not enabled on this tailnet` | Admin console → DNS → HTTPS Certificates |
| `MagicDNS is not enabled on this tailnet` | Admin console → DNS → MagicDNS |
| `holds no Tailscale device yet and TS_AUTHKEY is not set` | First run needs an auth key; later runs read the state dir |
| Process hangs printing a login URL | The auth key was rejected or is missing — check it is reusable and not expired |
| Device appears but stays "needs approval" | The key was not **pre-approved**, or device approval is on. Approve it, or mint a pre-approved key |
| `this device is not tagged as a Podium node` | The worker's auth key is not tagged `tag:podium-node` |
| `carries tag:podium-server` (403) | Something is dialling the control plane from the control plane's own device |
| `is bound to another Tailscale device` | A different machine is presenting this node's key. If deliberate: `podium node rekey NODE_ID` |
| `more than 5 attempts in 1m0s from this address` | The enrollment rate limit. Wait a minute |
| The name drifts to `podium-1`, `podium-2`, … | The tsnet state directory is not persisting |
| `/readyz` says `node key expires in Nd` | The **control plane's own device** key is inside 30 days. Tag the device, or give it *Disable key expiry* — the message names both. This is the server's device only; nothing warns you about a worker's |
| The node connects but no task ever runs | Not a networking problem: check `max_tasks` and that the spec's labels are a subset of the node's. `podium task get` prints `queued_reason` |
| `podium` asks for a token against an `https://` server | The CLI decides on the URL scheme. An `https://` server needs none; if one is configured it is sent anyway, which keeps a mixed setup working |
| A user gets 403 where you expected 401 | Their device carries an ACL tag. A tagged device is never treated as a person, because Tailscale reports the *tag owner's* profile for one |
| The **first** HTTPS request after a start hangs or times out, and the server logs `TLS handshake error … i/o timeout` | Not a failure. The certificate is issued **during that first handshake** — retry, and the second request answers in a fraction of a second. See below |
| Certificate errors from a browser or `curl` | HTTPS Certificates were enabled after the server started. Restart it: whether the tailnet permits certificates at all is checked once, at listen time, and a server that started before you turned them on will never look again |
| `cannot get a certificate for podium.<tailnet>.ts.net` | The device's name is not what you think. Check `PODIUM_TS_HOSTNAME`, and that no other device already owns that name |
| Everything worked for months, then a device silently left the tailnet | Its **device key** expired — a different clock from the auth key's, one per device, shown in the admin console. Disable key expiry on it, tag it, or re-authenticate it. A worker's `/readyz` will not have warned you; see [Device key expiry](#device-key-expiry-is-a-different-clock-and-it-is-the-one-that-takes-a-node-offline) |
| An ACL change takes effect for new connections only | Tailscale evaluates the policy at connection time. Restart the node to pick up a widened ACL |
| The ACL denies the node and you cannot tell why | `tailscale ping podium` from the worker, and use the admin console's ACL preview. Podium sees only "the connection did not arrive" |

### The first HTTPS request after a start is slow, and its log line looks like a failure

Two things happen at two different times:

- **At listen time** the server checks whether the tailnet permits certificates at all. That is
  the check a restart re-runs, and why turning HTTPS Certificates on *after* the server started
  needs a restart.
- **The certificate itself** is fetched lazily, inside the first TLS handshake. That handshake
  waits for the certificate to be issued, which can outrun a client's default timeout.

So the first request may hang and `curl` may give up, while the server logs:

```
http: TLS handshake error from 100.x.y.z:NNNNN: read tcp …: i/o timeout
```

That is Go's `net/http` saying *the client* left mid-handshake — not a rejection. **Retry.** The
certificate is cached, and the second request answers in a fraction of a second. Worry only if it
persists; then check what the server is actually serving:

```sh
openssl s_client -connect podium.<tailnet>.ts.net:443 \
  -servername podium.<tailnet>.ts.net </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates
```

## What is not built

- `mtls` transport (server-issued client certificates for teams that cannot adopt Tailscale) is
  deliberately deferred and has no step.
- Per-task tailnet attachment — giving a task container its own tailnet identity — is a later
  add-on. **There is no egress policy for task containers.** A task reaches its own sidecars and
  the internet; whether it can also reach the *host's* tailnet or LAN depends entirely on the
  host's routing and firewall, and Docker's default bridge setup forwards it. This has never
  been tested and nothing in Podium restricts it — **assume a task can reach whatever its worker
  can reach**, and firewall the host if that matters. See
  [`security.md`](security.md#3-a-task-container--untrusted).
- Tailscale Funnel (or equivalent) for the GitHub webhook mux, as above.
