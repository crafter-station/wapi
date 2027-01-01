# AGENTS.md

Working notes for anyone — human or agent — changing this repository. `README.md` is the front
door and `PLAN.md` holds the design reasoning; this file is the operational knowledge, including
the mistakes that already cost time.

---

## What this is

A self-hosted clone of the **WasenderAPI** HTTP interface, backed by Baileys. The defining
constraint is **strict wire fidelity**: the goal is that their published SDK runs against us
unmodified. That means reproducing inconsistencies rather than tidying them. When something in
this API looks wrong, the first question is "is this theirs?" — usually it is, and it stays.

The upstream documentation is mirrored under `docs/wasenderapi/` and is **gitignored** (their
prose is copyrighted). CI therefore skips the suites that read it. A skipped suite is honest;
a green tick on assertions that never ran is not.

---

## Commands

```bash
bun install
bun run typecheck          # every workspace with a tsconfig, derived from package.json
bun test                   # unit + contract suites
bun run contracts:generate # regenerate Zod contracts from the mirrored spec
node ops/check-dockerfile-manifests.mjs
bun  ops/check-sdk-in-sync.mjs   # bun, not node — it imports the TS contracts
```

Live integration tests need `DATABASE_URL` and self-skip without it:

```bash
set -a; . ./.env; set +a
bun test compat/integration.test.ts
```

The fidelity suite needs no phone and no production. Boot the stack against any empty database
and point it at a PAT — which is exactly what the `sandbox` CI job does:

```bash
bun run --cwd packages/db migrate
PORT=3102 bun run --cwd apps/gateway start &
PORT=3101 bun apps/api/src/index.ts &
WAPI_PAT=$(bun ops/seed-ci.ts) WAPI_BASE_URL=http://127.0.0.1:3101 bun test compat/sandbox.test.ts
```

Add `REDIS_URL` and a running `apps/webhook-worker` and the webhook-delivery test runs too — it
hosts its own sink, fabricates an inbound message and waits for the signed POST. Without Redis it
skips, because there is no worker and therefore no delivery.

The CLI runs from source in-repo, and compiles to the binary that ships:

```bash
bun run --cwd apps/cli wapi --help
bun build apps/cli/src/index.ts --compile --outfile /tmp/wapi   # what CI and releases build

bun ops/check-cli-in-sync.mjs        # does every operation have a command?
WAPI_CLI_BIN=/tmp/wapi WAPI_PAT=… bun test compat/cli.test.ts
```

On Windows, Git Bash rewrites `/api/...` arguments before the process sees them. The CLI recovers
and warns; `MSYS_NO_PATHCONV=1` stops it happening.

Browser tests need Chromium and real Clerk keys, both one-time:

```bash
bunx playwright install chromium
clerk env pull --file apps/web/.env.local   # then add a NEXT_PUBLIC_-prefixed publishable key
bun run --cwd apps/web e2e
```

See `apps/web/e2e/README.md` — it records three sign-in approaches that fail in ways that look
like success, and is worth reading before changing anything there.

---

## Layout

| Path | Runtime | Notes |
| --- | --- | --- |
| `apps/api` | Bun + Hono | the 46 cloned routes. **Stateless** |
| `apps/gateway` | **Node 22** | Baileys sockets. **Stateful**, internal RPC only, no public port |
| `apps/webhook-worker` | Node + BullMQ | delivery, retry, backoff, DLQ |
| `apps/web` | Next.js 16 | dashboard, guide, Clerk |
| `packages/contracts` | — | Zod contracts, response schemas, OpenAPI emit |
| `packages/core` | — | shared logic, `WhatsAppEngine` + `Storage` interfaces |
| `packages/db` | — | Drizzle schema + migrations |
| `packages/baileys-auth` | — | Postgres-backed `AuthenticationState` |
| `compat/` | — | SDK-compat, fidelity (sandbox) and live integration suites |
| `apps/cli` | Bun | `wapi` — one command per operation, compiled to a binary |
| `apps/web/e2e` | — | Playwright — the only thing that renders a page |
| `sdk/typescript` | — | TypeScript client. Types generated, surface hand-written |
| `sdk/python` | — | Python client. Stdlib only, same surface, snake_case |
| `sdk/go` | — | Go client. `net/http` only, nested module |
| `ops/` | — | backup, restore, retention, CI guards |

The gateway is Node, not Bun, because Baileys' WASM Signal bridge needs it. Everything else is
Bun. Do not "unify" this.

---

## The dashboard

Two halves, deliberately: an **operator console** (is this session healthy, what is it
configured to do) and a **developer workbench** (what contacts, groups, messages and webhook
deliveries exist). Everything session-scoped lives under `/sessions/{id}/…` — a contact list
without a session is meaningless, and a session picker on every page would re-express in UI
what the URL already says.

`apps/web/src/app/sessions/[id]/layout.tsx` resolves and authorises the session, so it is the
ownership check for every page beneath it.

`/audit` is the exception to the session-scoped rule and deliberately so: calls made with a PAT —
creating a session, rotating a key — belong to the account and have no session at all, so filing
the trail under a session would hide the actions most worth auditing.

**Where data comes from is a rule, not a habit:**

| | Source | Why |
| --- | --- | --- |
| Sessions, tokens | Postgres | no API equivalent that isn't PAT-scoped |
| Message log | Postgres | `message-logs` is PAT-authenticated upstream |
| Contacts, groups | our own API, internal `http://api:3001` | dogfooding: if `/api/contacts` breaks, the dashboard breaks |
| Doctor | our own API, public `https://api.wapi.crafter.run` | the edge is part of what it tests |

The web app must never hold a Personal Access Token. That is the whole reason account-scoped
reads go direct to the database rather than through HTTP.

**The doctor** (`apps/web/src/lib/doctor.ts`) has three rules that are not negotiable:

- Every call goes over the **public edge**, because "does this work end to end" includes TLS
  and the proxy.
- The only write is a message to the session's **own number**. Never a group, never a third
  party — a health check must be safe to press repeatedly.
- **`skipped` is not `fail`.** A session with no webhook is not broken. Reporting it as broken
  is how a health check earns a reputation for crying wolf and stops being read.

It verifies webhook delivery by reading what the worker recorded, never by repointing
`webhook_url` at our sink — that races with live traffic and can strand a session pointing
somewhere wrong if the run dies midway. The trade is that it proves *the worker got a 2xx*, not
that we saw the payload.

It does **not** run on a schedule, and should not: that is unattended WhatsApp traffic from a
bannable number, for a signal nobody is watching.

---

## Audit logs

Every API request lands one row in `audit_logs`: which credential acted, the endpoint, the route
pattern, headers, request, response, status, duration, IP and user agent.

**Read `packages/core/src/redact.ts` before touching any of it.** `Authorization` carries a full
WhatsApp credential, and the session detail and regenerate-key responses return `api_key` and
`webhook_secret` in plaintext because fidelity requires it. Recorded verbatim this table is a
list of every live key the system has issued.

The rule is **allow-list for headers, deny-list for bodies**. Header names are a small closed set
we control, so a future `x-internal-key` is excluded by default. Body shapes are open-ended, so an
allow-list would drop the fields that make the log useful — there secrets are stripped
recursively, bulk fields described rather than stored, arrays sampled and everything bounded.
`redact.test.ts` is the specification, written as "this must never appear".

Three properties, and they are ordered by how badly getting them wrong would hurt:

1. **It cannot leak.** See above.
2. **It cannot fail a request.** The insert is fire-and-forget with swallowed errors — no send
   should fail because bookkeeping did.
3. **It cannot slow the hot path.** The insert is not awaited.

The cost of (2): rows are **best-effort**. If Postgres is down nothing is written, and an
in-flight write is lost when the process is replaced. This is an operational record, not a
compliance ledger. Do not let anyone believe otherwise.

Registered *before* authentication, so a rejected request is recorded too — a sweep of failed
credentials is the thing an audit trail exists to show.

**Bodies carry message content.** Redaction removes credentials, not information: a send-message
body holds the message text and the recipient's number. `AUDIT_BODIES=off` keeps the metadata
trail without them. Retention nulls bodies at 7 days and deletes rows at 90 — metadata outlives
content because "which credential called what, when" is asked about last quarter far more often
than last week.

**No geolocation.** Cloudflare is DNS-only here, not proxying, so there is no `CF-IPCountry` and
`country` stays null. That is deliberate: a per-request GeoIP lookup would add a network
dependency to every call and hand client IPs to a third party. The column populates by itself if
proxying is ever enabled.

Webhook *triggers* are not duplicated here — they are in `webhook_dispatches` below.

---

## The sandbox

A second implementation of `WhatsAppEngine` — `SandboxEngine` in `apps/gateway` — so a fake
number and a fake WhatsApp go through the same routes and the same code as a real one. It exists
because linking a real number is the highest-friction step in this product and the one carrying
the ban risk.

`DispatchingEngine` **also implements the port**, which is what keeps this small: `resume.ts` and
every RPC route already type against `WhatsAppEngine`, so they are untouched and cannot tell there
are two engines. If you add a method to the port, all three of these must implement it.

Routing is the `sandbox` column, and then **each engine asserts its own precondition** — the fake
refuses a session not marked sandbox, Baileys refuses one that is. That is not redundancy. A
sandbox session reaching Baileys fails loudly; a **real session reaching the fake does not** — it
would return a `msgId`, show as sent in the dashboard and the audit log, and never leave the
building. One `if` in a dispatcher is exactly what a later refactor inverts.

**Derived, then mutable.** Identity and contacts are pure functions of the session id, so a
restart returns a session to a known state and fixtures stay assertable — a test can expect
`contacts[0].jid` rather than "some contact". Groups start derived the same way but accept
mutation, and the conversation is recorded, because a fake where `POST /api/groups` does not show
up in `GET /api/groups` teaches something untrue about the real endpoint.

All of it is in memory, and that part *is* the design: none of this is worth a table, and a
restart resetting a sandbox to its fixtures is a feature. `disconnect` and `restart` keep the
world — a dropped socket does not erase a phone — and `logout` is the deliberate reset.

Numbers use ITU country code **999**, which is unassigned and cannot route. A plausible-looking
number would eventually be generated in a live range and belong to a real person.

Two deliberate divergences from production, both documented to callers and both worth preserving:
`account_protection` pacing is ignored (it protects an asset the sandbox does not have, and a
five-second wait per send is how a suite stops being run), and `downloadMedia` returns a fixed
PNG so the decrypt-then-fetch path stays whole.

Controls live on the dispatcher, **not the port**: `WhatsAppEngine` describes what a WhatsApp
engine can do, and "fabricate an inbound message" or "read the phone's history" is not that.
Putting them there would oblige the Baileys engine to implement something it can never honour —
a real phone's history is not ours to read.

The dashboard's **Sandbox tab** (`/sessions/{id}/sandbox`) renders the fake as a chat, reading
`/rpc/sandbox-thread` straight from the gateway. Its composer writes *inbound*, deliberately:
sending already has an API, and what has no other affordance is making a message arrive — which
is the half that fires the webhook somebody is trying to debug. The tab is hidden and the page
404s for a real session.

**The write half of the surface is only testable here.** Group creation, participant changes,
leaving, blocking a contact — exercising any of them against a real number creates a real group,
adds or removes real people, or blocks somebody. Covered in `sandbox-engine.test.ts` and
`compat/sandbox.test.ts`; do not move them to the live suite.

**`proxy_url` is applied at connect, not pushed.** `BaileysEngine` builds a tunnelling agent from
it and gives it to *both* the WebSocket (`agent`) and the media transfers (`fetchAgent`). Setting
only the first is the subtle version of the bug this fixed: control traffic proxied, media not, so
the egress IP leaks on exactly the requests carrying the content. Being read at connect also means
a change takes effect on the next connect — a live socket cannot be re-pointed without rebuilding
it, and `account_protection` works the same way. An unusable proxy refuses the connect rather than
falling back to a direct one; falling back is the failure a proxy user would least want and least
likely notice.

---

## The CLI

`apps/cli` is a **pure API client**. It holds one Personal Access Token and nothing else: a PAT
can read any session's detail, and that response carries the session key, so the CLI fetches keys
on demand and caches them. There is no second credential, no `--key` flag, and no `regenerate` in
the happy path. It therefore works against the hosted deployment and against a stack you booted,
selected by profile — `~/.wapi/config/config.json`, plaintext at `0600`, env vars beating the file.

**Login is a device flow, and it lives on the dashboard** (`apps/web/src/app/cli`), not the public
API, so the cloned surface stays credential-only. Short code for the human, high-entropy poll token
for the terminal; approving mints an ordinary PAT named `cli@<hostname>` that shows on the tokens
page and revokes like any other.

Two guards, and they answer different questions:

- `ops/check-cli-in-sync.mjs` — does a command *exist* for every operation? Both directions: every
  operation claimed, and every claimed command resolving in the real tree. The mapping is one
  table in `apps/cli/src/coverage.ts`, like `SCOPES` in `generate.ts`.
- `compat/cli.test.ts` — do the commands *do what their names say*? It drives the **compiled
  binary** against a booted stack and asserts on what the server did. A coverage table can lie;
  only running the commands catches it.

**`wapi api` is deliberately not coverage.** The guard fails if anyone declares it. If the escape
hatch counted, the check would pass on day one and forever.

Rules worth keeping: commands mirror the SDK's nouns exactly, with `wapi send` as the single
alias; format never changes with the terminal (`--json` is explicit, colour follows the TTY);
exit `3` is reserved for credential problems, because this API's `403` reads like a permissions
failure and is really a configuration one; and destructive commands **refuse off a TTY** without
`-y` rather than guessing.

`wapi doctor` runs entirely client-side. That is why the operator routes have no doctor endpoint:
every check is an ordinary call a session key can make, and a check you just ran is already in
front of you.

---

## Logs and records

**Three** tables that are easy to confuse, answering three different questions:

- **`audit_logs`** — what was *called*. HTTP requests, written before authentication so a sweep of
  bad credentials shows as 401s rather than as nothing.
- **`session_logs`** — what happened to the *connection*. Status changes and restarts, written by
  the **webhook worker**, which is the only place a transition WhatsApp initiated is observed —
  the API would miss most of them. Best-effort: a diagnostic row must never cost the status update
  it accompanies. Serves `GET /api/whatsapp-sessions/{id}/session-logs`.
- **`messages`** — what was *sent*. Also the source for edit, delete and resend, which address a
  message by its integer `msgId` and look up the stored WhatsApp key. Scoped by session as well as
  id, so a valid `msgId` from another session is a 404 rather than a way to touch somebody else's
  message.

And two more, easy to confuse with each other:

- **`webhook_deliveries`** — what our own test *sink* received. Only ever populated for a
  session deliberately pointed at `/api/webhook-sink`.
- **`webhook_dispatches`** — what the worker *sent*, for any session including production ones
  delivering to a customer's app. One row per event keyed on the BullMQ job id, **updated in
  place**: retries go up to five, so per-attempt rows would multiply by five exactly on the
  sessions that are failing.

Recording must never throw. A failed insert after a successful POST would fail the job, BullMQ
would retry it, and a bookkeeping error would become a duplicate webhook.

---

## The engine port

`WhatsAppEngine` in `packages/core/src/engine.ts` is 34 methods, and **three** classes implement
it: `BaileysEngine`, `SandboxEngine`, and `DispatchingEngine` — which implements the port itself
so `resume.ts` and every RPC route stay unaware there are two engines. Adding a method means
adding it in all three, and TypeScript will say so.

Two rules have paid for themselves repeatedly:

**If a write has a matching read, the fake must reflect it.** `createGroup` once returned a
correctly-shaped group that `groups()` never listed, so "create then list" worked against Baileys
and silently did nothing against the sandbox — teaching the wrong thing about the real endpoint.
The same trap was avoided for `saveContact` by putting it on the port rather than writing the
contacts table from the API: each engine owns where its contacts come from, so a direct DB write
would have been invisible to a sandbox.

**Absence is a value, not an error.** `profilePicture` and a contact's `username` return `null`
far more often than not, because most accounts have neither and WhatsApp offers no way to ask.
Those are `200`s with nothing in them. Raising would turn the ordinary case into an error path and
make it indistinguishable from a JID that does not exist.

`dispatchStatus` in `apps/webhook-worker/src/events.ts` is a pure function *because* it cannot
be exercised live — the only paired session answers 200, so every production row is a
first-attempt success. BullMQ's `attemptsMade` counts attempts *before* the current one; that
off-by-one is version-sensitive and pinned by tests.

**Retention** runs in the backup container after the dump: payloads nulled at 7 days, rows
deleted at 30. Health stays useful for weeks; a payload is a debugging aid measured in hours
and carries real message content.

---

## The fidelity contract

This is the part most likely to be got wrong. Details in `packages/contracts/src/responses.ts`.

**Five success envelopes.** Do not write one `unwrap(res.data)` helper and assume it applies.

| Shape | Where |
| --- | --- |
| `{success, data}` | most routes |
| `{status}` — *no `success` key* | `GET /api/status` |
| `{success, api_key}` — top level | `POST …/regenerate-key` |
| `{success, publicUrl}` — top level | `POST /api/upload`, `POST /api/decrypt-media` |
| `{success, message}` | `POST …/restart` |
| `204`, no body | `DELETE /api/whatsapp-sessions/{id}` |

**Three failure envelopes**, and which one you get says *where* it failed:

- `{success: false, error}` — a route handler decided it.
- `{success: false, message, errors?}` — middleware decided it (auth, validation).
- `{message, retry_after}` — throttling, with **no `success` key**; Laravel short-circuits
  before the envelope is applied.

**Two unrelated pagination shapes:**

- `?paginated=true` on contacts and groups → `data: {items, pagination:{page, limit, total,
  totalPages}}`, `limit` default **20**. Consumers check `totalPages === ceil(total/limit)` and
  reject the page otherwise.
- Message and session logs → Laravel's length-aware paginator, **minus** the `links` array.

**Other inherited oddities:** `status` is SCREAMING_CASE in connect responses and lowercase
everywhere else. Contacts are keyed on `jid` in lists and `id` in the detail route (we emit
both). Groups carry `jid`/`id` and `name`/`subject`. `GET /api/messages/{msgId}/info` returns
the *WhatsApp* record, so `messageTimestamp` is a **string** (protobuf int64) and `status` a
**number** (ack enum), unlike everywhere else.

`msgId` is our own Postgres sequence starting at 100000 — not WhatsApp's id, which is `key.id`.

### Extensions

Anything of ours goes in `packages/contracts/src/extensions.ts`, never in `generated/routes.ts`
— that file is rewritten wholesale by `contracts:generate`, and folding an addition into
`ROUTES` would falsify the "46 routes" claim that a test asserts and `/health` reports. The two
counts are reported separately for that reason.

The bar is high. Fidelity means their SDK runs unmodified, and an endpoint they never call
cannot break that — but each addition is one more thing true of wapi and not of the interface it
claims to clone. Extending an *existing documented route* is worse and stays off the table:
that changes behaviour a client already knows.

**The four Passkey endpoints are the one part of the interface not cloned, and cannot be.**
`/api/passkey/{pending,confirm,response}` and `…/passkey-token` broker a WhatsApp WebAuthn
ceremony through WasenderAPI's own service plus a "Device Link Helper" Chrome extension. Baileys
has no such API — its only mention of the word is a telemetry constant in `WAM/constants.js` —
so cloning them would mean inventing behaviour and reporting it as fidelity. They answer 501,
which is honest, and `/health` counts 46 cloned routes rather than 50.

Baileys *does* expose `requestPairingCode(phoneNumber)`, which solves the same problem — linking
without scanning a QR — by a different route. That would be a wapi extension, not a clone, and is
an open decision rather than an oversight.

Current extensions: `POST /api/messages/react` (they emit `messages.reaction` as a webhook but
document no way to send one), `POST /api/messages/audio-sticker` (a WhatsApp feature newer than
the interface — and deliberately *not* `stickerUrl` + `audioUrl` on `send-message`, which is the
"extending a documented route" case above), the three `/api/sandbox/*` controls, and
`webhook_hmac`, which is dashboard-only. `/health` reports the cloned count and the extension count separately, so "29
routes" stays a true claim about fidelity.

---

## SDKs

`sdk/` holds one client per language — TypeScript and Python today. `sdk/README.md` records the
shape every port must follow, and it is worth reading before adding one: a port should reproduce
the *decisions* (six envelopes, three failure shapes, `list()` separate from `page()`), not just
the endpoints. An SDK that faithfully exposes the awkwardness has not earned its place.

**When you change a route or a response schema, every SDK is part of the change.** CI enforces
it:

```bash
bun run --cwd sdk/typescript generate   # refresh src/types.gen.ts
# add or update the method in sdk/typescript/src/resources/
# and the matching one in sdk/python/wapi/resources/
bun ops/check-sdk-in-sync.mjs
```

That guard makes four checks — generated types current, and one coverage check *per language*.
**Extend it when you add a language**; a rule nobody enforces is a rule that drifts, and the
coverage failure is silent in exactly the same way for every port. Stale generated types would eventually surface as a type
error; **an endpoint with no method is silent**, and that is the one it exists for — the same
class of drift as a hardcoded list in CI, which this repository has now hit three times.

**Types are generated, ergonomics are hand-written**, and that split is deliberate rather than
laziness. Every OpenAPI generator derives method names from `operationId`, and ours are
mechanical path transliterations — `postApiWhatsappSessionsWhatsappSessionRegenerateKey`. Running
one would buy correct types at the cost of a surface nobody wants to call. Renaming thirty
operations in a generator config is the same work as writing thirty methods, minus the ability to
group them into sub-resources.

**No client is published to a registry**, and the three ecosystems differ sharply in how well
that works — each instruction in `sdk/README.md` was run before it was written:

| | Install | |
| --- | --- | --- |
| Go | `go get github.com/crafter-station/wapi/sdk/go@main` | resolves subdirectory modules natively |
| Python | `pip install "git+https://…#subdirectory=sdk/python"` | pip understands `#subdirectory` |
| TypeScript | `npx giget@latest gh:…/sdk/typescript/src src/wapi` | **npm cannot install a subdirectory**, so it is vendored |

`npm install github:crafter-station/wapi` resolves the monorepo *root* package, which is private
and not the SDK. That is a package-manager limitation, not something the repository can route
around.

That is why the TypeScript sources import with **`.js` specifiers pointing at `.ts` files**.
TypeScript resolves those under both `nodenext` and `bundler`, so a vendored copy compiles in an
ordinary project; `.ts` specifiers would force `allowImportingTsExtensions` on the consumer,
which in turn forces `noEmit` and breaks anyone who builds. Do not "simplify" them back.

**The `wapi-nextjs` skill does not ship its own client.** It vendors this SDK and adds a
`server-only` wrapper, which is the one thing an SDK cannot express because it is a Next.js
concern rather than an API one. It used to carry a hand-written client covering thirteen of the
thirty operations with no drift guard on it — if you find yourself adding a second client
anywhere, that is the failure mode to remember.

**Every client has zero runtime dependencies** — global `fetch` in TypeScript, `urllib` in
Python, `net/http` in Go. Something dropped into other people's projects should not drag a dependency tree behind
it, and this is JSON in, JSON out, one header.

**Only TypeScript has generated types.** Python returns dicts and Go has hand-written structs,
because there is no emitter for either and several responses are deliberately loose — `/info`
returns WhatsApp's own record. The guard proves every *operation* has a method in every language;
it cannot prove Go's structs still match a changed response. Keep those in step by hand.

The Python client is **synchronous**, unlike the TypeScript one. That is the idiom on each side:
most Python callers here are scripts and workers, and a sync client composes with
`asyncio.to_thread` more easily than the reverse does.

The generator reads the **OpenAPI document**, not `@wapi/contracts` internals, because that is
the artifact the Go and Python ports will also read.

---

## The docs site

`apps/web/content/docs` is 22 MDX pages served by Fumadocs at `/docs`. It replaced a single
1,194-line TSX page; nothing links to the old `#anchor` URLs.

**The API reference is a separate thing and stays that way.** Scalar renders `/openapi.json` at
`api.wapi.crafter.run/docs`, generated from `packages/contracts`. The guides carry the reasoning
and deep-link into it per operation; neither duplicates the other. Do not fold one into the other
without a decision to do so.

Three things are generated rather than written, and should stay that way:

- The **CLI command table** (`components/command-table.tsx`) from `COVERAGE` joined against the
  route contract. A hand-written list would be the fourth enumeration of the 58 operations and the
  only unchecked one.
- The **"operations covered"** block on each page, from the same `operations:` frontmatter the
  guard reads, so page and guard cannot disagree.
- **`llms.txt`**, from the page tree.

`ops/check-docs-in-sync.mjs` fails CI when an operation is documented by no page, when a page
claims an id that no longer exists, or when two pages claim the same one. The reference lists every
endpoint automatically, so it is the *prose* that falls behind silently — this is the only thing
that notices. It found ten session-lifecycle operations documented nowhere on its first run.

**Traps, both found by running it:**

- `proxy.ts` needs `"/docs(.*)"`, not `"/docs"`. An exact match let the index work while every page
  below it redirected to Clerk. Same shape as the `/api/webhook-sink` and `webmanifest` bugs.
- Fumadocs emits dual-theme shiki output but ships **no rule consuming `--shiki-dark`**, and
  `globals.css` scopes its swap to `.code .shiki`, which is the site's own component. Without the
  rule in `docs.css` every snippet renders light-on-dark. A Playwright test asserts the computed
  token colour.

`next-themes` is switched off (`theme.enabled: false`). This site themes on
`prefers-color-scheme` with no `.dark` class; a toggle in the docs would disagree with the
dashboard. Fumadocs' 26 `--color-fd-*` tokens are mapped onto the site's own in `docs.css`, so dark
mode needs no second definition.

---

## Verification layers

Each catches something the others cannot. Do not collapse them.

1. **Unit** — pure logic.
2. **Contract** (`packages/contracts`) — our response schemas parse *their* documented
   examples. Catches drift from the interface being cloned. Skips without the mirror.
3. **SDK compat** (`compat/sdk-compat.test.ts`) — their real npm client against us.
4. **Fidelity** (`compat/sandbox.test.ts`) — the whole stack booted against an empty database,
   driven through a sandbox session. Envelopes, status codes, validation, pagination arithmetic
   and auth boundaries. Runs in CI on every push, so a broken envelope fails a check instead of
   a client.
5. **Browser** (`apps/web/e2e`, Playwright) — the dashboard and the docs actually rendered. Public
   pages signed out — including every docs page, looped rather than spot-checked, because after the
   split the failures worth catching are per-page; signed in, every page including a full session
   workspace, driven against a real empty database. Nothing else here opens a page: typecheck proves the TypeScript is sound and
   `next build` proves the routes compile, and neither can tell you a button does nothing or that
   a nav is unusable on a phone — both of which it found on its first run.
6. **CLI** (`compat/cli.test.ts`) — the compiled `wapi` binary against the same booted stack,
   asserting on what the server did rather than on exit codes. The only check that catches a
   coverage table claiming a command that does nothing.
7. **Live integration** (`compat/integration.test.ts`) — real HTTP against production,
   including parsing live responses with the schemas `/openapi.json` publishes. This is what
   catches a handler drifting from its own documentation.

The line between 4 and 7 is **what a test proves**, not what is convenient. Anything a fake can
fail belongs in 4, where it runs before deploy. Anything only a real linked number can fail —
Baileys pairing, a message reaching a phone, WhatsApp resolving a number or a LID, a real
encrypted media node — belongs in 7 and must never be moved. A fake cannot catch what a fake
does not do.

**Group mutations live in 4 and stay there.** Exercising them for real means creating a real group
and adding real people to it, which is the one part of the surface nobody should rehearse on a
live number.

CI runs 1–5. The `sandbox` job boots Postgres, Redis, the gateway, the API and the webhook worker;
the `browser` job does the same plus Chromium, and skips loudly without a `CLERK_SECRET_KEY`
secret — `clerkMiddleware` contacts Clerk at runtime, so without real credentials every page 400s
and a suite would assert against an error page rather than the app.

Everything expensive learned in this repo was invisible to unit tests: a NOT NULL violation
inside the auth store, middleware registered after its routes, a bind mount that never resolved.

---

## Deploying

```bash
git push origin main   # that is the deploy
```

**Pushing to `main` is the deploy.** The Dokploy compose has `autoDeploy: true` on `main` with
`sourceType: github`, so it redeploys itself. `vps compose redeploy zHI9vuip7TU9vSuCH71QU`
forces one — useful when only an environment variable changed, since that is not a push — but
after an ordinary push it is redundant, and you can poll `composeStatus` until `"done"` instead.

**Releases are tags, and there are two of them.**

```bash
git tag v0.3.2 && git tag sdk/go/v0.3.2
git push origin v0.3.2 sdk/go/v0.3.2
```

`.github/workflows/release.yml` fires on `v*` and cross-compiles the CLI for three platforms
from one Linux runner. The second tag builds nothing: Go resolves a module in a subdirectory
through a **path-prefixed** tag, so `go get …/sdk/go@v0.3.2` only works if `sdk/go/v0.3.2`
exists. `v*` does not match across `/`, so the second tag cannot double-fire the workflow.

Bump `apps/cli/package.json` first — the CLI reads its `--version` from there, and a binary
reporting a version that does not match its tag sends bug reports at the wrong code. The SDK
READMEs and the docs page pin the tag too; `ops/check-sdk-in-sync.mjs` does not check versions.

**A gateway redeploy drops the WhatsApp session.** It reconnects from stored credentials, but
not instantly — POST `…/3/connect` with a PAT and poll `GET /api/status` until `connected`
before running live tests, or they fail with a misleading `409`.

Backups run in-container (`ops/backup.sh`) and verify themselves by restoring into a scratch
database. A backup that has never been restored is not a backup.

---

## Traps

**YAML eats an unquoted hex key.** `ENCRYPTION_KEY: 000…001` in a workflow parses as an integer
and loses its leading zeros, arriving as `"1"`. Every request touching an encrypted column then
500s. Quoted values only — and this is invisible locally, because nothing else in the repo puts a
key through a YAML parser.

**Bun auto-loads `.env`.** A local process therefore has credentials CI does not, which is how the
first sandbox CI run passed `/api/upload` locally and 503'd on the runner. When rehearsing a CI
job, assume your shell is more privileged than the runner.

**Session status only reaches Postgres via Redis.** Nothing writes `connected` except the webhook
worker, reacting to the gateway's event on `wapi:events`. The dashboard's own Connect button talks
to the gateway directly and persists nothing. With Redis or the worker down, the gateway pairs a
session perfectly and the dashboard shows "disconnected" indefinitely.

Every one of these has already broken something here.

**Build / deploy**

- **`vps compose` reporting `done` means the build finished, not that containers have swapped.**
  Verifying a deploy immediately after can test the *old* container and read as a broken feature.
  Give it a few seconds, or check for something only the new build does.
- **A stray `nul` file breaks `git add -A`** with "short read while indexing nul" — it is a
  Windows reserved device name that some tool in the toolchain writes to as if it were a path.
  The commit then fails while a chained deploy ships the previous build. Now gitignored; it
  happened three times before that.

- **Every workspace manifest must reach the Dockerfile deps stage.** `bun install
  --frozen-lockfile` validates the *whole* workspace, so a missing `package.json` reads as
  lockfile drift and the image refuses to install. This shipped four times.
  `ops/check-dockerfile-manifests.mjs` guards it — and its first version hardcoded
  `packages/*`/`apps/*`, so it missed `compat`. Derive lists from `package.json`, never restate
  them.
- **`public/` is not in Next's standalone output.** It must be copied explicitly in the
  Dockerfile or every static asset 404s in production while working in `next dev`.
- **Next 16 renamed `middleware.ts` → `proxy.ts`.** With the old name the build still prints
  "Proxy (Middleware)", so it looks wired, but Clerk cannot detect it and every `auth()` throws.
- **The Clerk matcher skips static assets by extension.** Anything not in that list falls
  through to `auth.protect()` and 307s to sign-in — silently, if a browser rather than a person
  fetches it. `site.webmanifest` was missing and the PWA manifest redirected to a login page.

**Baileys / gateway**

- **`JSON.stringify(undefined, BufferJSON.replacer)` returns `undefined`**, which becomes SQL
  NULL and aborts the whole insert. This silently prevented credentials from ever persisting —
  the phone reported "can't log in" with nothing in the logs. Filter undefined before writing.
- **Pairing is `creds.me`, not `creds.registered`.** `registered` belongs to the pairing-code
  flow and stays false after a QR pair.
- **Disconnect reason 515 (`restartRequired`) means the scan was ACCEPTED.** Treat it as
  success and reconnect. Misread twice.
- **`connect()` must be idempotent for any state**, not just `connected`. Otherwise pressing
  Connect during `need_scan` opens a second socket, both rotate QRs, and scanning fails.
- **Baileys v7 removed the in-memory store.** There is no "ask the socket for contacts", and
  `resyncAppState` emits nothing on a session that already has sync data. Contacts are derived
  from event traffic into `packages/db`.
- **Baileys' WAProto silently drops what it does not know.** The generated decoder skips unknown
  fields, and `toJSON` re-drops anything set by hand afterwards. A message type newer than the
  pinned Baileys therefore arrives as a message with *no content* — no error, no log. Audio
  stickers (`Message` field 134) were lost this way; `audio-sticker-proto.ts` patches the running
  proto, and its first test fails on the Baileys upgrade that makes the patch redundant. whatsmeow's
  proto runs ahead of Baileys' and is the place to check a field Baileys seems not to have.
- **An unacked stanza blocks everything behind it, and the session still reads `connected`.**
  WhatsApp sends contacts' statuses as `<status>`, which Baileys rc14 never acks. Messages then
  arrive only in bursts after a reconnect, every 50 minutes. `status-ack.ts` acks them. The sign
  is `stream errored out` with an `ack` node: its `class` is the tag nobody is listening for.
- **libsignal can print key material to stdout.** `quiet-signal.ts` diverts console to pino
  before any socket exists. Keep it first.

**Dashboard**

- **`server-only` throws outside a server component.** To run a module that imports it under
  bun — a script that exercises `doctor.ts`, say — pass `--conditions react-server`, which
  resolves the package to its no-op entry.
- **`webhook_hmac` is settable only from the dashboard.** The column exists and the worker
  honours it, but the API's `PUT` never accepts it: HMAC is a wapi addition rather than part of
  the cloned interface. Anything that documents it as an API field is wrong.

**Other**

- **Hono `app.use` only applies to routes registered after it.** Middleware ordering is a real
  bug source here.
- **SSE:** stash cleanup somewhere it actually runs, and never `enqueue` on a closed controller.
- **Windows/git:** a stray `nul` file (from a `> nul` redirect) makes `git add -A` die with
  `mmap failed`. A failed commit followed by a deploy silently ships the *previous* code —
  **always check `git log` after committing.** This has happened twice.

---

## Conventions

- **Comments explain *why*, not *what*.** Most comments in this repo record a decision or a
  trap. Match that density; do not narrate code.
- **Commit per feature**, conventional prefixes, body explains the reasoning. Never push
  unasked.
- **Never restate a list that can be derived** — the Dockerfile check and the typecheck script
  both exist because a hardcoded list drifted.
- Prefer fixing a broken script over documenting the breakage.

---

## Inferred, not verified

State these as inferences if you rely on them (see `PLAN.md` §10):

- The `msgId` sequencing scheme and `pn-from-lid` miss behaviour.
- The ack mapping on `/info` — `0` error, `1` pending, `2` sent, `3` delivered, `4` read. It is
  Baileys' own enum and their example showing `2` for a sent message corroborates it, but the
  mapping itself is not documented.
- UploadX's SDK on Bun is lightly exercised. 0.4.0 (the MinIO → S3 migration) passed an
  upload, signed read and delete from Bun against hosted UploadX while the app was still on
  MinIO; the same path after UploadX moves the app to S3 (CloudFront URLs) is untested. Keep
  `@uploadx-sdk/core` at ≥ 0.4.0: an older SDK gets `410` once the app is on S3, and media
  routes then fail.
- **Audio stickers have never been sent or received against real WhatsApp from this repo.** The
  field numbers are verified against whatsmeow's proto and the encoding against an independent
  decoder, but everything about how a phone *treats* the message is second-hand, from
  Baileys #2932: the exact `audio/ogg; codecs=opus` mimetype, `premium: 0`, the ~1 MB ceiling,
  and that the audio blob uses the ordinary audio media keys. It is a WhatsApp beta.

---

## Safety

- **Session 3 is a real, live WhatsApp number.** Tests write to *its own* number, never to a
  group. An early probe of mine posted to a real 13-person group by accident; that is why the
  rule is written down rather than remembered.
- Machine credentials (PATs, session keys) are minted here but verified locally against hashed
  Postgres rows — never through Clerk. Clerk guards humans only.
- Session API keys are stored **AES-256-GCM encrypted**, not hashed, because fidelity requires
  returning them in plaintext from the detail route. The lookup column is a hash so auth never
  needs to decrypt.
- Driving WhatsApp this way is against its terms and a number can be banned. Do not add
  anything that increases send volume or looks like evasion without saying so explicitly.
