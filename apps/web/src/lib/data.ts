import "server-only";
import { auth } from "@clerk/nextjs/server";
import { and, count, desc, eq, gte, ilike, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  accounts,
  auditLogs,
  cliAuthRequests,
  createDb,
  doctorRuns,
  messages,
  personalAccessTokens,
  webhookDispatches,
  whatsappSessions,
  type AuditLog,
  type DoctorRun,
  type Message,
  type WebhookDispatch,
  type WhatsappSession,
} from "@wapi/db";
import {
  decryptSecret,
  encryptSecret,
  generateApiKey,
  generatePat,
  generateWebhookSecret,
  hashToken,
} from "@wapi/core";

/**
 * Dashboard data access.
 *
 * The dashboard reads Postgres directly rather than calling the public API. It is the same
 * application, and going through HTTP would mean minting a credential for ourselves just to
 * read our own rows. The public API stays the boundary for *clients*, not for this app.
 *
 * Every query is scoped by the Clerk user's account. There is no code path here that reads a
 * session without first resolving `accountId` from the signed-in user.
 */

let dbSingleton: ReturnType<typeof createDb> | null = null;
function db() {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL is not set");
  /**
   * Four per process — and Next runs several server workers, so the real total is a multiple of
   * this. `DB_POOL_MAX` exists for managed Postgres with a small ceiling, where the symptom is a
   * 500 on whichever page is opened once the limit is reached, which reads as a bug in that page.
   */
  dbSingleton ??= createDb(url, { max: Number(process.env["DB_POOL_MAX"]) || 4 });
  return dbSingleton.db;
}

export function getDb() {
  return db();
}

/** Resolve (and lazily create) the account row for the signed-in Clerk user. */
export async function currentAccountId(): Promise<number> {
  const { userId } = await auth();
  if (!userId) throw new Error("not signed in");

  const [existing] = await db()
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.clerkUserId, userId))
    .limit(1);
  if (existing) return existing.id;

  const [created] = await db()
    .insert(accounts)
    .values({ clerkUserId: userId })
    .onConflictDoUpdate({ target: accounts.clerkUserId, set: { plan: "pro" } })
    .returning({ id: accounts.id });
  return created!.id;
}

export async function listSessions(): Promise<WhatsappSession[]> {
  const accountId = await currentAccountId();
  return db()
    .select()
    .from(whatsappSessions)
    .where(eq(whatsappSessions.accountId, accountId))
    .orderBy(desc(whatsappSessions.createdAt));
}

export async function getSession(id: number): Promise<WhatsappSession | null> {
  const accountId = await currentAccountId();
  const [row] = await db()
    .select()
    .from(whatsappSessions)
    .where(and(eq(whatsappSessions.id, id), eq(whatsappSessions.accountId, accountId)))
    .limit(1);
  return row ?? null;
}

export async function createSession(input: {
  name: string;
  phoneNumber: string;
  accountProtection: boolean;
}): Promise<WhatsappSession> {
  const accountId = await currentAccountId();
  const apiKey = generateApiKey();
  const [row] = await db()
    .insert(whatsappSessions)
    .values({
      accountId,
      name: input.name,
      phoneNumber: input.phoneNumber,
      accountProtection: input.accountProtection,
      webhookSecret: generateWebhookSecret(),
      // Hashed for lookup, encrypted so the detail view can show it (PLAN.md §1).
      apiKeyHash: hashToken(apiKey),
      apiKeyEncrypted: encryptSecret(apiKey),
      status: "disconnected",
    })
    .returning();
  return row!;
}

export async function deleteSession(id: number): Promise<void> {
  const accountId = await currentAccountId();
  await db()
    .delete(whatsappSessions)
    .where(and(eq(whatsappSessions.id, id), eq(whatsappSessions.accountId, accountId)));
}

export async function listTokens() {
  const accountId = await currentAccountId();
  return db()
    .select({
      id: personalAccessTokens.id,
      name: personalAccessTokens.name,
      lastUsedAt: personalAccessTokens.lastUsedAt,
      createdAt: personalAccessTokens.createdAt,
    })
    .from(personalAccessTokens)
    .where(
      and(eq(personalAccessTokens.accountId, accountId), isNull(personalAccessTokens.revokedAt)),
    )
    .orderBy(desc(personalAccessTokens.createdAt));
}

/**
 * Mint a Personal Access Token.
 *
 * The plaintext is returned exactly once and never stored — only its hash is. That differs
 * deliberately from the session API key, which their API returns on every GET and so must be
 * recoverable. Nothing forces a PAT to be readable twice, so it isn't.
 */
export async function createToken(name: string): Promise<string> {
  const accountId = await currentAccountId();
  const token = generatePat();
  await db()
    .insert(personalAccessTokens)
    .values({ accountId, name, tokenHash: hashToken(token) });
  return token;
}

export async function revokeToken(id: number): Promise<void> {
  const accountId = await currentAccountId();
  await db()
    .update(personalAccessTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(personalAccessTokens.id, id), eq(personalAccessTokens.accountId, accountId)));
}

/**
 * The webhook events a session can subscribe to.
 *
 * Derived from what the worker actually emits (`apps/webhook-worker/src/events.ts`) rather
 * than from the upstream documentation, because a checkbox for an event we never publish is a
 * setting that silently does nothing.
 *
 * An empty selection means *everything*, which is their semantic and is surfaced in the UI —
 * it reads as "no events" otherwise, which is the opposite of what it does.
 */
export const WEBHOOK_EVENTS = [
  "messages.upsert",
  "messages.received",
  "messages-personal.received",
  "messages.update",
  "messages.delete",
  "messages.reaction",
  "message-receipt.update",
  "message.sent",
  "session.status",
  "chats.upsert",
  "chats.update",
  "chats.delete",
  "contacts.upsert",
  "contacts.update",
  "groups.upsert",
  "groups.update",
  "group-participants.update",
  "call",
] as const;

export type SessionSettings = {
  webhookUrl: string | null;
  webhookEnabled: boolean;
  webhookHmac: boolean;
  webhookEvents: string[];
  proxyUrl: string | null;
  accountProtection: boolean;
  logMessages: boolean;
  readIncomingMessages: boolean;
  autoRejectCalls: boolean;
  alwaysOnline: boolean;
  ignoreGroups: boolean;
  ignoreChannels: boolean;
  ignoreBroadcasts: boolean;
};

/** Scoped by account like every other write here; an id from a form is never trusted. */
export async function updateSessionSettings(
  id: number,
  settings: SessionSettings,
): Promise<void> {
  const accountId = await currentAccountId();
  await db()
    .update(whatsappSessions)
    .set({ ...settings, updatedAt: new Date() })
    .where(and(eq(whatsappSessions.id, id), eq(whatsappSessions.accountId, accountId)));
}

/**
 * Issue a new API key, invalidating the old one immediately.
 *
 * Both columns move together: `apiKeyHash` is what authentication looks up, `apiKeyEncrypted`
 * is what the detail view can decrypt and show. Writing one without the other would leave the
 * session either unauthenticatable or displaying a key that no longer works.
 */
export async function regenerateSessionKey(id: number): Promise<string | null> {
  const accountId = await currentAccountId();
  const apiKey = generateApiKey();
  const [row] = await db()
    .update(whatsappSessions)
    .set({
      apiKeyEncrypted: encryptSecret(apiKey),
      apiKeyHash: hashToken(apiKey),
      updatedAt: new Date(),
    })
    .where(and(eq(whatsappSessions.id, id), eq(whatsappSessions.accountId, accountId)))
    .returning({ id: whatsappSessions.id });
  return row ? apiKey : null;
}

/** The decrypted session key, account-scoped. The only reason the dashboard can call our API. */
export async function sessionApiKey(id: number): Promise<string | null> {
  const session = await getSession(id);
  if (!session?.apiKeyEncrypted) return null;
  try {
    return decryptSecret(session.apiKeyEncrypted);
  } catch {
    return null;
  }
}

/**
 * The message log.
 *
 * Read straight from Postgres rather than through `GET /api/whatsapp-sessions/{id}/message-logs`,
 * which is PAT-authenticated by the upstream design. Using it here would mean the web app held
 * an account-level credential purely to read its own rows.
 */
export async function listMessages(
  sessionId: number,
  page: number,
  perPage = 50,
): Promise<{ rows: Message[]; total: number }> {
  if (!(await getSession(sessionId))) return { rows: [], total: 0 };
  const [tally] = await db()
    .select({ n: count() })
    .from(messages)
    .where(eq(messages.sessionId, sessionId));
  const rows = await db()
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(desc(messages.msgId))
    .limit(perPage)
    .offset((page - 1) * perPage);
  return { rows, total: tally?.n ?? 0 };
}

/** Outbound webhook attempts, newest first. Health lives here; payloads live on the row. */
export async function listDispatches(
  sessionId: number,
  page: number,
  perPage = 50,
): Promise<{ rows: WebhookDispatch[]; total: number }> {
  if (!(await getSession(sessionId))) return { rows: [], total: 0 };
  const [tally] = await db()
    .select({ n: count() })
    .from(webhookDispatches)
    .where(eq(webhookDispatches.sessionId, sessionId));
  const rows = await db()
    .select()
    .from(webhookDispatches)
    .where(eq(webhookDispatches.sessionId, sessionId))
    .orderBy(desc(webhookDispatches.lastAttemptAt))
    .limit(perPage)
    .offset((page - 1) * perPage);
  return { rows, total: tally?.n ?? 0 };
}

/** The last doctor verdict per session, for the health column on the sessions list. */
export async function latestDoctorRuns(): Promise<Map<number, DoctorRun>> {
  const accountId = await currentAccountId();
  const rows = await db()
    .select({ run: doctorRuns })
    .from(doctorRuns)
    .innerJoin(whatsappSessions, eq(whatsappSessions.id, doctorRuns.sessionId))
    .where(eq(whatsappSessions.accountId, accountId));
  return new Map(rows.map((r) => [r.run.sessionId, r.run]));
}

export async function getDoctorRun(sessionId: number): Promise<DoctorRun | null> {
  if (!(await getSession(sessionId))) return null;
  const [row] = await db().select().from(doctorRuns).where(eq(doctorRuns.sessionId, sessionId));
  return row ?? null;
}

/**
 * The audit trail, account-scoped.
 *
 * Top-level rather than under a session because it is not session-scoped data: calls made with a
 * Personal Access Token — creating a session, rotating a key — belong to the account and have no
 * session at all. Filing them under a session would hide exactly the actions most worth auditing.
 */
/**
 * What the audit list can be narrowed by.
 *
 * Every field here is one the table already stores — this adds no columns, it stops throwing away
 * what was being recorded. `route` is the *pattern* rather than the concrete path, so filtering by
 * endpoint means "every call to this endpoint" rather than "every call with this group id in it".
 */
export type AuditFilter = {
  sessionId?: number;
  status?: "errors";
  /** An exact status code, for when "errors" is too broad — 429 and 503 are different problems. */
  code?: number;
  method?: string;
  route?: string;
  /** Matched with a prefix, so 203.0.113 finds a subnet rather than only one address. */
  ip?: string;
  credential?: string;
  /** Substring, case-insensitive. Useful for picking one client out of a shared address. */
  userAgent?: string;
};

/** The `where` clauses a filter implies, shared by the list and its tally so they cannot diverge. */
function auditWhere(accountId: number, filter: AuditFilter) {
  const where = [eq(auditLogs.accountId, accountId)];
  if (filter.sessionId !== undefined) where.push(eq(auditLogs.sessionId, filter.sessionId));
  // 4xx and 5xx together: "what went wrong" rarely means one or the other.
  if (filter.status === "errors") where.push(gte(auditLogs.status, 400));
  if (filter.code !== undefined) where.push(eq(auditLogs.status, filter.code));
  if (filter.method) where.push(eq(auditLogs.method, filter.method.toUpperCase()));
  if (filter.route) where.push(eq(auditLogs.route, filter.route));
  // Prefix rather than equality: an operator chasing an address usually wants its neighbours too.
  if (filter.ip) where.push(ilike(auditLogs.ip, `${filter.ip}%`));
  if (filter.credential === "none") where.push(isNull(auditLogs.credentialKind));
  else if (filter.credential) where.push(eq(auditLogs.credentialKind, filter.credential));
  if (filter.userAgent) where.push(ilike(auditLogs.userAgent, `%${filter.userAgent}%`));
  return where;
}

/**
 * The values worth offering as suggestions, from this account's own rows.
 *
 * Read from the data rather than hardcoded: an endpoint list taken from the route contract would
 * offer 58 options, most of which this account has never called, and would miss anything a proxy
 * or a stray client actually hit. Capped because these fill a picker, not a report.
 */
export async function auditFilterOptions(): Promise<{
  routes: string[];
  ips: string[];
  methods: string[];
}> {
  const accountId = await currentAccountId();
  const scope = eq(auditLogs.accountId, accountId);
  // Only the recent past: a year of history would make these lists useless as a picker.
  const recent = and(scope, gte(auditLogs.createdAt, new Date(Date.now() - 30 * 86_400_000)));

  const [routes, ips, methods] = await Promise.all([
    db()
      .selectDistinct({ v: auditLogs.route })
      .from(auditLogs)
      .where(and(recent, isNotNull(auditLogs.route)))
      .orderBy(auditLogs.route)
      .limit(80),
    db()
      .select({ v: auditLogs.ip, n: count() })
      .from(auditLogs)
      .where(and(recent, isNotNull(auditLogs.ip)))
      .groupBy(auditLogs.ip)
      // Busiest first: the address somebody is looking for is usually a frequent one.
      .orderBy(desc(count()))
      .limit(25),
    db()
      .selectDistinct({ v: auditLogs.method })
      .from(auditLogs)
      .where(recent)
      .orderBy(auditLogs.method)
      .limit(10),
  ]);

  return {
    ips: ips.map((r) => r.v).filter((v): v is string => Boolean(v)),
    methods: methods.map((r) => r.v).filter((v): v is string => Boolean(v)),
    routes: routes.map((r) => r.v).filter((v): v is string => Boolean(v)),
  };
}

export async function listAuditLogs(
  page: number,
  perPage = 50,
  filter: AuditFilter = {},
): Promise<{ rows: AuditLog[]; total: number }> {
  const accountId = await currentAccountId();
  const where = auditWhere(accountId, filter);

  const [tally] = await db()
    .select({ n: count() })
    .from(auditLogs)
    .where(and(...where));
  const rows = await db()
    .select()
    .from(auditLogs)
    .where(and(...where))
    .orderBy(desc(auditLogs.id))
    .limit(perPage)
    .offset((page - 1) * perPage);
  return { rows, total: tally?.n ?? 0 };
}

/** One audit entry, account-scoped so an id from the URL cannot reach another account's row. */
export async function getAuditLog(id: number): Promise<AuditLog | null> {
  const accountId = await currentAccountId();
  const [row] = await db()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.id, id), eq(auditLogs.accountId, accountId)))
    .limit(1);
  return row ?? null;
}


/** How many sandbox sessions one account may hold. Mirrors the API's own cap. */
export const MAX_SANDBOX_SESSIONS = 25;

/**
 * Create a sandbox session — a fake number on a fake WhatsApp.
 *
 * Written here rather than through `POST /api/sandbox/sessions` for the same reason every other
 * account-scoped write is: going through the public API would mean the web app holding a Personal
 * Access Token to reach its own rows. The number is derived from the id, exactly as the API does
 * it, so a session created from either side is indistinguishable.
 */
export async function createSandboxSession(name: string): Promise<WhatsappSession> {
  const accountId = await currentAccountId();
  const [tally] = await db()
    .select({ n: count() })
    .from(whatsappSessions)
    .where(and(eq(whatsappSessions.accountId, accountId), eq(whatsappSessions.sandbox, true)));
  if ((tally?.n ?? 0) >= MAX_SANDBOX_SESSIONS) {
    throw new Error(`You already have ${MAX_SANDBOX_SESSIONS} sandbox sessions.`);
  }

  const apiKey = generateApiKey();
  const [row] = await db()
    .insert(whatsappSessions)
    .values({
      accountId,
      apiKeyEncrypted: encryptSecret(apiKey),
      apiKeyHash: hashToken(apiKey),
      name,
      // Replaced below once the id exists; already unassigned, so never mistakable for a real one.
      phoneNumber: "+999",
      sandbox: true,
      status: "disconnected",
      webhookSecret: generateWebhookSecret(),
    })
    .returning();

  const [session] = await db()
    .update(whatsappSessions)
    .set({ phoneNumber: `+999${String(row!.id).padStart(8, "0")}` })
    .where(eq(whatsappSessions.id, row!.id))
    .returning();
  return session!;
}

/** One line of a sandbox conversation, as the gateway records it. */
export type SandboxMessage = {
  at: string;
  /** A document's filename — the only readable thing a document bubble has. */
  fileName: string | null;
  fromMe: boolean;
  id: string;
  jid: string;
  kind: string;
  /** The file a media send pointed at, so the bubble can show it rather than name its kind. */
  mediaUrl: string | null;
  text: string | null;
};

/**
 * Read the fake conversation for a sandbox session.
 *
 * Straight to the gateway, because this has no public endpoint and should not get one: it is a
 * view of the fake phone's own history, and a real session has no equivalent for us to be
 * faithful to. Returns empty rather than throwing — an unreachable gateway or a session that has
 * never been connected should render an empty chat, not an error page.
 */
export async function sandboxThread(sessionId: number): Promise<SandboxMessage[]> {
  const base = process.env["GATEWAY_URL"] ?? "http://gateway:3002";
  const res = await fetch(`${base}/rpc/sandbox-thread`, {
    body: JSON.stringify({ sessionId }),
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Token": process.env["GATEWAY_TOKEN"] ?? "",
    },
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);

  if (!res?.ok) return [];
  const body = (await res.json().catch(() => null)) as { thread?: SandboxMessage[] } | null;
  return body?.thread ?? [];
}

/** A pending CLI login, as the approval page needs to show it. */
export type CliRequest = { createdAt: Date; expiresAt: Date; hostname: string | null; id: number };

/**
 * Look up a pending CLI login by its user code.
 *
 * Deliberately not account-scoped: nobody owns a request until somebody approves it, which is the
 * step that binds it to an account. Returns null for expired or already-approved codes so the page
 * can say which, rather than showing a button that will fail.
 */
export async function findCliRequest(userCode: string): Promise<CliRequest | null> {
  const [row] = await db()
    .select()
    .from(cliAuthRequests)
    .where(eq(cliAuthRequests.userCode, userCode.trim().toUpperCase()))
    .limit(1);

  if (!row || row.approvedAt || row.expiresAt.getTime() < Date.now()) return null;
  return { createdAt: row.createdAt, expiresAt: row.expiresAt, hostname: row.hostname, id: row.id };
}

/**
 * Approve a CLI login: mint a token for the signed-in account and park it for collection.
 *
 * The token is an ordinary PAT — it appears in the tokens page, it revokes like any other, and
 * revoking it logs that machine out. Giving CLI logins a hidden lifecycle would mean a credential
 * you cannot audit from the UI.
 *
 * It is encrypted at rest between here and the CLI's next poll, with the same key as session API
 * keys, because the plaintext exists exactly once and has to survive the gap somehow.
 */
export async function approveCliRequest(userCode: string): Promise<boolean> {
  const accountId = await currentAccountId();
  const request = await findCliRequest(userCode);
  if (!request) return false;

  const token = generatePat();
  await db().insert(personalAccessTokens).values({
    accountId,
    name: `cli@${request.hostname ?? "unknown"}`,
    tokenHash: hashToken(token),
  });

  await db()
    .update(cliAuthRequests)
    .set({ accountId, approvedAt: new Date(), tokenEncrypted: encryptSecret(token) })
    .where(eq(cliAuthRequests.id, request.id));
  return true;
}
