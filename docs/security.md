# What this protects

This page says which secrets VBCDX holds, where each one lives, who can read it, how to cut
access off, and what this release does not protect against. It describes the installed services:
the sidecar on each agent host, the control plane, Keyhole and Dispatch. How to install them is in
[sidecar.md](sidecar.md), [control-plane.md](control-plane.md),
[keyhole-server.md](keyhole-server.md) and [dispatch-server.md](dispatch-server.md).

## The secrets and where they live

| Secret | Where | Who can read it |
|---|---|---|
| A tool's key (an API key a tool call needs) | `keyhole.db` in Keyhole's state directory, sealed with the instance's key-encryption key (KEK) | the Keyhole server, which opens it in memory only to seal it to a request (which a compromised control plane can make itself; see "What you trust"). Nobody holds it in the clear at rest |
| The KEK | `kek` in Keyhole's state directory (`/var/lib/vbcdx-keyhole/<instance>`, 0700 `vbcdx-keyhole`, files 0600) | the `vbcdx-keyhole` user and root on the Keyhole host |
| A tool's key during a call | the sidecar's memory on the agent host, for that one call | the sidecar process (its user) and root on that host, during the call |
| Your signed-in session (CLI) | `~/.vbcdx/credentials/services/<instance>/session.json`, 0600 | you and root on that host. The control plane keeps only a hash of it |
| The sidecar's TCP caller token | `caller.token` in the sidecar's state directory, 0600 | the sidecar's user and root. The sidecar keeps only a hash to compare against |
| Link keys (each service's mTLS key for the control-plane link) | `link.key` in each service's state directory (0700, the service's user) | that service's user and root on its host |
| The control plane's state | `/var/lib/vbcdx-control/<instance>` (`control.db`, SQLite: users' password hashes, session hashes, the sidecar and service registry), 0700 `vbcdx-control`, files 0600 | the `vbcdx-control` user and root on the control-plane host |
| Dispatch's webhook secrets | Dispatch's database, sealed with `SESSION_SECRET` if it is set, otherwise with `webhook.key` in Dispatch's state directory (`/var/lib/vbcdx-dispatch/<instance>`, 0700 `vbcdx-dispatch`, files 0600) | the `vbcdx-dispatch` user and root on the Dispatch host |
| Dispatch's messages | `dispatch.db` and `nats/` in Dispatch's state directory, **not encrypted at rest** | the `vbcdx-dispatch` user and root on the Dispatch host |
| The tunnel CA key | `tunnel/ca.key` in the control plane's state directory (`tunnel/` 0700, files 0600) | the `vbcdx-control` user and root on the control-plane host. It signs every sidecar's client certificate, so whoever holds it can make a certificate the tunnel accepts for an enrolled sidecar's identity. Acting as a user still needs that user's session or password, but the same host also vouches for sidecars to Keyhole (see "What you trust") |
| A sidecar's tunnel credentials | `tunnel/` in the sidecar's state directory (0700, files 0600): `tunnel.key` and `tunnel.crt` (its client key and certificate), `control-ca.crt`, `sidecar-id`, and `grant.x25519` (an X25519 private key) | the sidecar's user and root on that host. Whoever holds `tunnel.key` with its certificate can connect to the control plane as that sidecar until it is revoked. The sidecar refuses to start with wider modes or another owner |

Settings files (`*.toml`, `*.env` under `/etc/vbcdx…`) are 0640, root and the service's group. The
installer writes no secret into them. A secret you add there yourself (Dispatch's `SESSION_SECRET`,
a database URL with a password) is readable by the service's group. An
enrollment token is written to a 0600 file and never printed. Passwords are read from stdin or from
a 0600 file, never from the command line.

### A uid bound to a principal

A binding stores no secret. It says that on one enrolled sidecar, in one organization, a local uid
acts as one user or agent: a row in the control plane's `peer_bindings` table, keyed on the sidecar
and the organization, so a uid bound on one sidecar means nothing on another.

It is made on the sidecar's **admin socket only**: `vbcdx config service sidecar auth bind`, with
`auth unbind` and `auth bindings` beside it, and all three answer 403 on the main socket. With no
`--uid`, the binding is the caller's own uid, the one the sidecar read from their connection, to
themselves. An org admin (an Owner or userAdmin) may instead name a different uid with `--uid N`,
but only to an agent of that organization: `--uid` without `--agent` is refused, because nobody
binds another uid to a person. What guards a binding is not that a uid can't be named, but who may
make one, from where, and with what proof: every binding op needs a signed-in person's session and
is served only on the sidecar host's admin socket, and naming a different uid also needs an Owner
or userAdmin of the organization, aimed at an agent. An agent cannot make or change one: its tool
calls carry no session, and every binding op needs one.

A bound uid may make **tool calls** on the main socket with no `Authorization` header, and nothing
else: every other main-socket op still needs a session. At call time the uid is the one the sidecar
read from the connection the call arrived on (`SO_PEERCRED`); the call names no uid, and the
binding made on the admin socket is what gives that uid a principal. The `vbcdx-local-peer` header
carries it to the control plane, and it is authority only from the sidecar's tunnel peer, which
sets it from the peer's credentials and never copies one a client sent.

**The boundary is the sidecar, not the relay.** `vbcdx install mcp <org>` writes the harness an
entry for the shipped `vbcdx-mcp-relay`, which connects to the sidecar's main socket and forwards
MCP requests. The relay holds no credential and names no principal: the sidecar answers it exactly
as it answers any other process of that uid that opens the socket, so a uid that skips the relay
and connects directly gets the same binding and nothing more. What the relay buys is the stdio
transport the harness needs, not a narrower grant. If a harness must reach only some tools, give
that uid a principal with those grants (or run the agent as another user), not a different relay.

The entry the installer writes for it holds no `env`, `headers` or `url`: it is the relay's
absolute path, `--socket <the instance's main socket>` and `--org <org>`. The relay reads no
environment and no file but the socket. The organization the entry names is not authority the
relay or the installer grants, and this installer does not check it: the control plane resolves the
caller's binding on every call and scopes it to the org in the request's path. That check is
`vbcdx-core`'s: `crates/vbcdx-control/tests/bindings.rs`
(`a_binding_names_the_caller_of_a_tool_call_and_of_nothing_else`) refuses a uid with no binding,
and the same uid sent for another org; `crates/vbcdx-sidecar/tests/mcp.rs`
(`no_peer_and_no_binding_get_nothing`) refuses a caller it cannot name, and a uid the control plane
has no binding for, before anything is resolved or sent.

Uid 0 is never bound, and neither is an overflow uid: 65534, or this host's own when it was changed
(`/proc/sys/kernel/overflowuid`), which is what every process from outside the sidecar's user
namespace reads as. The control plane refuses all three (`vbcdx-core`
`crates/vbcdx-control/src/store.rs`, `bindable_uid`), and a sidecar never vouches for its own host's
overflow uid (`crates/vbcdx-sidecar/src/api.rs`, `vouched_uid`), so such a caller has no uid a
binding could act for.

### A connection passed to another process

A tool call is named by the uid that opened the connection, so a connection passed on is authority
passed on. From VBCDX/vbcdx-core `docs/tool-calls.md`:

> Any process holding that connection, passed to it (`SCM_RIGHTS`) or inherited, acts as that user,
> and any process running as that user can reach the same tools with or without the relay. Identity
> is per OS user: run roles that need different grants as different users, and never pass the
> connection to another user's process.

Each relay process opens its own connection and keeps it open; after a drop, its next message opens
a new one, and no message is sent twice (`docs/tool-calls.md:139-143`).

## How a tool's key travels

This is the only way a tool gets a key from Keyhole. The installer writes no credential file,
and no harness configuration it writes holds a key or a header. A tool package that asks for a key
is refused at `vbcdx install tool`, and the installer gives no role a credential, for git or for
any other tool.

One rendered tool uses a key that the installer doesn't manage: **Hermes web search**. Its plugin
reads the Hermes profile's own model-provider key (`HERMES_PROVIDER_API_KEY`, or else
`LITELLM_SEARCH_API_KEY`) from the profile's environment and sends it as a bearer token only to
the configured search gateway (`VBCDX_AGENTS_HERMES_WEB_SEARCH_URL`). It refuses redirects and uses
no proxy, so the key goes to no other host. Point the search gateway at the same gateway as the
model, so the key goes nowhere the model key doesn't already go. A later release moves search
behind the sidecar.

Git you set up yourself for the agent's OS user (a credential helper, an SSH key) is your
deployment's configuration, outside what this protects.

When an agent calls a tool that needs a key, the agent never sees the key:

1. The agent calls the sidecar on its own host.
2. The sidecar asks Keyhole, over its tunnel to the control plane, for the key. It sends a public key
   it made for this one request.
3. Keyhole seals the key to that request key and sends it back. The seal also binds the tag, the
   request id, the tool, the slot, the tool's version and a digest of the tool's whole definition
   (its address, actions, slot placement, timeout and private-address allowance).
4. The sidecar rebuilds that binding from the definition it is about to use, opens the key only if
   it matches, makes the call itself and passes back the service's reply.

So a relay on the way can't redirect a key to another address or tool: a changed definition
doesn't open. That holds against a relay that only passes the reply on. It doesn't hold against a
**compromised control plane**: the control plane vouches for which sidecar is asking, and the
request key isn't yet bound to that sidecar, so a control plane that lies can ask Keyhole with a
key of its own and open the value. This release trusts the control plane for that (see "What you
trust" and "What this release doesn't protect against"). The key is not written to disk, not put
in a log, and not returned on the agent's socket. Nothing is cached in this version: every call asks Keyhole again.
Details: [VBCDX/vbcdx-core `docs/tool-calls.md`](https://github.com/VBCDX/vbcdx-core/blob/main/docs/tool-calls.md)
and [VBCDX/keyhole `docs/resolve.md`](https://github.com/VBCDX/keyhole/blob/main/docs/resolve.md).

## What you trust

- **Root on each host.** Root (and the service's own user) on a host can read every secret that host
  holds: the KEK on the Keyhole host, the tunnel CA key on the control-plane host, the session file,
  the tunnel credentials and a key in memory during a call on the agent host. Nothing here defends
  against a compromised root.
- **The tunnel CA on the control-plane host.** It decides which sidecars the tunnel accepts. Keep
  that host as closely held as the Keyhole host.
- **The control plane** checks every session and forwards requests, and it decides who is signed in
  and who is a member. An honest control plane relays a tool's key only sealed, so it never holds it
  in the clear and can't redirect it (above). **You also trust it with the keys themselves:** it
  vouches for which sidecar asks Keyhole, so a compromised control plane can request any granted
  key, at any time, with a request key of its own, and read it. Keep the control-plane host as
  closely held as the Keyhole host.
- **The installer's own inputs.** The integrations file decides which programs start for a stdio
  service, so the installer reads it only when no one but its owner can change it: a regular file
  (not a symlink), owned by you or root, writable by no one else, and its own directory not
  writable by others unless that directory is sticky. Directories above it aren't checked, nor who
  owns its directory. Otherwise it stops with exit 2.

## Cutting access off

| To stop | Do | Takes effect |
|---|---|---|
| a session that may have leaked | `vbcdx config service sidecar auth logout` (signs the session out on the control plane; deleting the file alone doesn't) | at once |
| a sidecar (a lost or compromised agent host) | `vbcdx-control sidecars revoke <id> --yes` on the control-plane host | at once: its open links are closed (idle or not), its sessions end, and new requests are refused. A request already in flight is cut after at most 250 ms |
| a service (Keyhole or Dispatch) | `vbcdx-control services revoke <name> --yes` | at once: its open link is closed and new forwarded requests are refused. A request already in flight is cut after at most 250 ms |
| one member of an organization | `vbcdx config service sidecar users suspend …` (an org admin) | their next request in that organization is refused |
| a service on a host, for good | `sudo vbcdx remove service <name> --wipe`: it deletes the state too (keys, databases, the KEK, the tunnel CA key). Use `--wipe` **in place of** a plain remove: a plain remove keeps the state, and a later `--wipe` then exits 2 and deletes nothing | at once, on that host |
| a service on a host, for now | `sudo vbcdx service <name> stop` | at once, on that host; its state stays |

A session also ends by itself after 12 hours, and it is bound to the sidecar it was made on.

Versions up to 0.2.14 of the installer wrote per-role credential files under
`~/.vbcdx/credentials/`. This version doesn't read them, and `vbcdx doctor` fails and lists each
one until it is gone. Deleting such a file revokes nothing: revoke the token at its service first,
then delete the file. The `services/` directory there is the CLI session store above and stays.

The control plane logs one line per routed request that reaches it through the tunnel: the peer
(the sidecar's id or the service's name), the method, the route template and the status. It never
logs a path's values, a query, a header value, a body or a token. A request to an unknown route, a
ping or an enrollment isn't logged; a request refused because its peer is revoked is. So the
control plane alone can show what a sidecar did on its routes, including the refusals after its
revoke.

### A uid binding

- `auth unbind` ends one at once: that uid's next tool call on the sidecar is refused unless it
  carries a session. A binding made with a `ttl` also ends by itself.
- Suspending a member or revoking the sidecar ends it at the next call. Revoking a sidecar deletes
  every binding made on it.
- Removing a person, or deleting an organization, deletes that principal's bindings in the same
  transaction, so nothing outlives the principal it stands for.

## What this release doesn't protect against

- **A compromised root on any host.** See "What you trust".
- **A compromised control plane.** It can request any key granted in the organizations Keyhole
  accepts it for, at any time, even with no sidecar online, by asking Keyhole with a request key of
  its own. Keyhole records every value it releases before it releases it, in its own store, which
  the control plane's service user can't write: who it was for, which sidecar was named, and the
  tool and slot. Each sidecar logs every tool call it makes, at the default log level (the
  organization, tool, slot and time). A release in Keyhole's audit log that the named sidecar's log
  doesn't show is how you'd see this. If the control plane and Keyhole share a host, root there can
  read Keyhole's keys directly anyway (see "Root on each host"). Binding the request key to a key
  registered for each sidecar, so the control plane can't substitute one, is planned for a later
  release.
- **A service that echoes its request headers.** The key reaches the tool's service and nothing
  else, but a service that sends its request headers back in its reply would hand the key to
  whoever made the call. Grant only tools whose service doesn't do that.
- **Dispatch messages aren't encrypted at rest.** The `vbcdx-dispatch` user and root on the Dispatch
  host can read them. Only its webhook secrets and sign-in cookie are sealed.
- **Credential files from an earlier installer version.** They stay on disk, with working
  tokens, until you revoke the tokens and delete the files. vbcdx only reports them.
- **A plain remove leaves the keys on disk.** `vbcdx remove service <name>` without `--wipe` keeps
  the state directory: the control plane's `control.db` and `tunnel/ca.key`, Keyhole's `kek` and
  `keyhole.db`, Dispatch's database, messages and `webhook.key`, and the link keys. A later `remove … --wipe` exits 2 and deletes nothing. Delete them
  by hand, as root, or use `--wipe` from the start.
- **A tampered Keyhole reply costs one DNS lookup.** The sidecar resolves the tool's host before it
  opens the key, so a reply that fails at the seal has already caused one lookup. It still fails
  closed: no key is opened and no call is made.
- **The sealed key's `ttl` isn't bound by the seal.** That is safe while nothing is cached, which is
  the case in this version.
- **The bundled SQLite.** The control plane (`vbcdx-control`, which ships in the `@vbcdx/sidecar`
  package) is built with SQLite 3.46.0, under a time-boxed advisory exception (RUSTSEC-2026-0459,
  until 2026-11-23). The sidecar binary contains no SQLite, and Keyhole and Dispatch bundle 3.54.1,
  which the advisory doesn't affect. The advisory concerns a
  database or its write-ahead log written by a less trusted party. Each daemon opens only its own
  database, in a state directory it refuses unless that directory is owned by the service's user and
  closed to everyone else, so a crafted file needs that user or root already. A newer SQLite comes
  with a dependency update that isn't in this release.
