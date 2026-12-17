import { sql } from "drizzle-orm";
import { currentAccountId, getDb, listSessions } from "@/lib/data";
import {
  type MetricsRange,
  bucketKey,
  buildWindow,
  resolveSessionScope,
  runBounded,
} from "./metrics-core";

export type {
  MetricsBucket,
  MetricsRange,
  MetricsWindow,
} from "./metrics-core";
export { MetricsScopeError, buildWindow, bucketKey, parseRange, parseSessionFilter, resolveSessionScope, runBounded } from "./metrics-core";

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

type Row = Record<string, unknown>;

export type RequestPoint = {
  bucket: string;
  label: string;
  ok: number;
  err4xx: number;
  err5xx: number;
  p50Ms: number;
  p95Ms: number;
};

export type MessagePoint = {
  bucket: string;
  label: string;
  outbound: number;
  inbound: number;
  failed: number;
};

export type EndpointStat = {
  method: string;
  route: string;
  calls: number;
  errors: number;
  errorRate: number;
  p95Ms: number;
};

export type SessionStat = {
  id: number;
  name: string;
  phoneNumber: string;
  status: string;
  sandbox: boolean;
  requests: number;
  errors: number;
  messagesSent: number;
  messagesFailed: number;
  reconnects: number;
  doctorVerdict: string | null;
};

export type RecipientStat = {
  remoteJid: string;
  count: number;
  failed: number;
  lastAt: string;
};

export type FailureItem = {
  kind: "api" | "message" | "webhook";
  at: string;
  title: string;
  detail: string;
  href: string;
};

export type DashboardMetrics = {
  range: MetricsRange;
  sessionId: number | null;
  sessions: { id: number; name: string; phoneNumber: string; status: string }[];
  kpis: {
    sessionsTotal: number;
    sessionsConnected: number;
    sessionsDisconnected: number;
    sessionsNeedScan: number;
    requestsTotal: number;
    requests2xx: number;
    requests4xx: number;
    requests5xx: number;
    errorRate: number;
    p50Ms: number;
    p95Ms: number;
    messagesTotal: number;
    messagesOutbound: number;
    messagesInbound: number;
    messagesDelivered: number;
    messagesFailed: number;
    messageFailureRate: number;
    webhooksTotal: number;
    webhooksDelivered: number;
    webhooksRetrying: number;
    webhooksFailed: number;
    webhookSuccessRate: number;
    webhookAvgMs: number;
  };
  requestsSeries: RequestPoint[];
  messagesSeries: MessagePoint[];
  topEndpoints: EndpointStat[];
  sessionStats: SessionStat[];
  topRecipients: RecipientStat[];
  recentFailures: FailureItem[];
};

export async function getDashboardMetrics(
  range: MetricsRange,
  sessionId?: number | null,
): Promise<DashboardMetrics> {
  const accountId = await currentAccountId();
  const sessions = await listSessions();
  const scopedId = resolveSessionScope(sessions, sessionId);
  const scopedSessions = scopedId === null ? sessions : sessions.filter((s) => s.id === scopedId);
  const db = getDb();

  const { buckets, from, to, format } = buildWindow(range);
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const truncUnit = range === "24h" ? "hour" : "day";

  const sessionCond = scopedId === null ? sql`` : sql`AND session_id = ${scopedId}`;
  const msgSessionCond = scopedId === null ? sql`` : sql`AND m.session_id = ${scopedId}`;
  const whSessionCond = scopedId === null ? sql`` : sql`AND w.session_id = ${scopedId}`;
  const directSessionCond = scopedId === null ? sql`` : sql`AND s.id = ${scopedId}`;

  const [
    reqSummaryRows = [],
    reqSeriesRows = [],
    msgSummaryRows = [],
    msgSeriesRows = [],
    whSummaryRows = [],
    endpointRows = [],
    sessionAggRows = [],
    recipientRows = [],
    apiFailRows = [],
    msgFailRows = [],
    whFailRows = [],
  ] = await runBounded([
    () =>
      db.execute(sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE status >= 200 AND status < 400)::int AS ok2xx,
          count(*) FILTER (WHERE status >= 400 AND status < 500)::int AS err4xx,
          count(*) FILTER (WHERE status >= 500)::int AS err5xx,
          coalesce(round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p50_ms,
          coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p95_ms
        FROM audit_logs
        WHERE account_id = ${accountId}
          AND created_at >= ${fromIso}::timestamptz
          AND created_at < ${toIso}::timestamptz
          ${sessionCond}
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT
          to_char(date_trunc(${sql.raw(`'${truncUnit}'`)}, created_at AT TIME ZONE 'UTC'), ${format}) AS bucket,
          count(*) FILTER (WHERE status >= 200 AND status < 400)::int AS ok,
          count(*) FILTER (WHERE status >= 400 AND status < 500)::int AS err4xx,
          count(*) FILTER (WHERE status >= 500)::int AS err5xx,
          coalesce(round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p50_ms,
          coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p95_ms
        FROM audit_logs
        WHERE account_id = ${accountId}
          AND created_at >= ${fromIso}::timestamptz
          AND created_at < ${toIso}::timestamptz
          ${sessionCond}
        GROUP BY 1
        ORDER BY 1
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE m.from_me = true)::int AS outbound,
          count(*) FILTER (WHERE m.from_me = false)::int AS inbound,
          count(*) FILTER (WHERE m.status IN ('sent', 'delivered', 'read'))::int AS delivered,
          count(*) FILTER (WHERE m.status = 'failed')::int AS failed
        FROM messages m
        JOIN whatsapp_sessions s ON s.id = m.session_id
        WHERE s.account_id = ${accountId}
          AND m.created_at >= ${fromIso}::timestamptz
          AND m.created_at < ${toIso}::timestamptz
          ${msgSessionCond}
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT
          to_char(date_trunc(${sql.raw(`'${truncUnit}'`)}, m.created_at AT TIME ZONE 'UTC'), ${format}) AS bucket,
          count(*) FILTER (WHERE m.from_me = true AND m.status <> 'failed')::int AS outbound,
          count(*) FILTER (WHERE m.from_me = false)::int AS inbound,
          count(*) FILTER (WHERE m.status = 'failed')::int AS failed
        FROM messages m
        JOIN whatsapp_sessions s ON s.id = m.session_id
        WHERE s.account_id = ${accountId}
          AND m.created_at >= ${fromIso}::timestamptz
          AND m.created_at < ${toIso}::timestamptz
          ${msgSessionCond}
        GROUP BY 1
        ORDER BY 1
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE w.status = 'delivered')::int AS delivered,
          count(*) FILTER (WHERE w.status = 'retrying')::int AS retrying,
          count(*) FILTER (WHERE w.status = 'failed')::int AS failed,
          coalesce(round(avg(w.duration_ms))::int, 0) AS avg_ms
        FROM webhook_dispatches w
        JOIN whatsapp_sessions s ON s.id = w.session_id
        WHERE s.account_id = ${accountId}
          AND w.last_attempt_at >= ${fromIso}::timestamptz
          AND w.last_attempt_at < ${toIso}::timestamptz
          ${whSessionCond}
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT
          method,
          coalesce(route, path) AS route,
          count(*)::int AS calls,
          count(*) FILTER (WHERE status >= 400)::int AS errors,
          coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p95_ms
        FROM audit_logs
        WHERE account_id = ${accountId}
          AND created_at >= ${fromIso}::timestamptz
          AND created_at < ${toIso}::timestamptz
          ${sessionCond}
        GROUP BY 1, 2
        ORDER BY calls DESC
        LIMIT 12
      `) as unknown as Promise<Row[]>,

    /**
     * Per-session health.
     *
     * The aggregates hang off the session row rather than being joined to it, so the account and
     * session filters are written once, in the outer query, and a filtered dashboard cannot show a
     * table that disagrees with its own KPIs. The doctor verdict comes from a single latest row per
     * session, which keeps the table at one row per session however many runs are stored.
     */
    () =>
      db.execute(sql`
        SELECT
          s.id,
          s.name,
          s.phone_number,
          s.status,
          s.sandbox,
          a.requests,
          a.errors,
          m.sent AS messages_sent,
          m.failed AS messages_failed,
          l.reconnects,
          d.verdict AS doctor_verdict
        FROM whatsapp_sessions s
        LEFT JOIN LATERAL (
          SELECT
            count(*)::int AS requests,
            count(*) FILTER (WHERE status >= 400)::int AS errors
          FROM audit_logs al
          WHERE al.account_id = ${accountId}
            AND al.session_id = s.id
            AND al.created_at >= ${fromIso}::timestamptz
            AND al.created_at < ${toIso}::timestamptz
        ) a ON true
        LEFT JOIN LATERAL (
          SELECT
            count(*) FILTER (WHERE m.from_me = true)::int AS sent,
            count(*) FILTER (WHERE m.status = 'failed')::int AS failed
          FROM messages m
          WHERE m.session_id = s.id
            AND m.created_at >= ${fromIso}::timestamptz
            AND m.created_at < ${toIso}::timestamptz
        ) m ON true
        LEFT JOIN LATERAL (
          SELECT count(*) FILTER (WHERE status IN ('disconnected', 'connecting'))::int AS reconnects
          FROM session_logs sl
          WHERE sl.session_id = s.id
            AND sl.occurred_at >= ${fromIso}::timestamptz
            AND sl.occurred_at < ${toIso}::timestamptz
        ) l ON true
        LEFT JOIN LATERAL (
          SELECT dr.verdict
          FROM doctor_runs dr
          WHERE dr.session_id = s.id
          ORDER BY dr.ran_at DESC
          LIMIT 1
        ) d ON true
        WHERE s.account_id = ${accountId}
          ${directSessionCond}
        ORDER BY s.id ASC
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT
          m.remote_jid,
          count(*)::int AS count,
          count(*) FILTER (WHERE m.status = 'failed')::int AS failed,
          max(m.created_at) AS last_at
        FROM messages m
        JOIN whatsapp_sessions s ON s.id = m.session_id
        WHERE s.account_id = ${accountId}
          AND m.from_me = true
          AND m.created_at >= ${fromIso}::timestamptz
          AND m.created_at < ${toIso}::timestamptz
          ${msgSessionCond}
        GROUP BY m.remote_jid
        ORDER BY count DESC
        LIMIT 8
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT id, method, coalesce(route, path) AS route, status, error, created_at
        FROM audit_logs
        WHERE account_id = ${accountId}
          AND status >= 400
          AND created_at >= ${fromIso}::timestamptz
          AND created_at < ${toIso}::timestamptz
          ${sessionCond}
        ORDER BY created_at DESC
        LIMIT 8
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT m.msg_id, m.session_id, m.remote_jid, m.failed_reason, m.created_at
        FROM messages m
        JOIN whatsapp_sessions s ON s.id = m.session_id
        WHERE s.account_id = ${accountId}
          AND m.status = 'failed'
          AND m.created_at >= ${fromIso}::timestamptz
          AND m.created_at < ${toIso}::timestamptz
          ${msgSessionCond}
        ORDER BY m.created_at DESC
        LIMIT 6
      `) as unknown as Promise<Row[]>,

    () =>
      db.execute(sql`
        SELECT w.session_id, w.event, w.status_code, w.last_error, w.attempts, w.last_attempt_at
        FROM webhook_dispatches w
        JOIN whatsapp_sessions s ON s.id = w.session_id
        WHERE s.account_id = ${accountId}
          AND w.status = 'failed'
          AND w.last_attempt_at >= ${fromIso}::timestamptz
          AND w.last_attempt_at < ${toIso}::timestamptz
          ${whSessionCond}
        ORDER BY w.last_attempt_at DESC
        LIMIT 6
      `) as unknown as Promise<Row[]>,
  ]);

  const rs = reqSummaryRows[0] ?? {};
  const ms = msgSummaryRows[0] ?? {};
  const ws = whSummaryRows[0] ?? {};

  const requestsTotal = num(rs["total"]);
  const requests4xx = num(rs["err4xx"]);
  const requests5xx = num(rs["err5xx"]);
  const messagesTotal = num(ms["total"]);
  const messagesFailed = num(ms["failed"]);
  const webhooksTotal = num(ws["total"]);
  const webhooksDelivered = num(ws["delivered"]);

  // Fill continuous time buckets
  const reqByKey = new Map<string, Row>();
  for (const r of reqSeriesRows) reqByKey.set(bucketKey(r["bucket"], range), r);

  const requestsSeries: RequestPoint[] = buckets.map((b) => {
    const r = reqByKey.get(b.key);
    return {
      bucket: b.key,
      label: b.label,
      ok: num(r?.["ok"]),
      err4xx: num(r?.["err4xx"]),
      err5xx: num(r?.["err5xx"]),
      p50Ms: num(r?.["p50_ms"]),
      p95Ms: num(r?.["p95_ms"]),
    };
  });

  const msgByKey = new Map<string, Row>();
  for (const r of msgSeriesRows) msgByKey.set(bucketKey(r["bucket"], range), r);

  const messagesSeries: MessagePoint[] = buckets.map((b) => {
    const r = msgByKey.get(b.key);
    return {
      bucket: b.key,
      label: b.label,
      outbound: num(r?.["outbound"]),
      inbound: num(r?.["inbound"]),
      failed: num(r?.["failed"]),
    };
  });

  const topEndpoints: EndpointStat[] = endpointRows.map((r) => {
    const calls = num(r["calls"]);
    const errors = num(r["errors"]);
    return {
      method: String(r["method"] ?? "GET"),
      route: String(r["route"] ?? "/"),
      calls,
      errors,
      errorRate: calls > 0 ? Math.round((errors / calls) * 1000) / 10 : 0,
      p95Ms: num(r["p95_ms"]),
    };
  });

  const sessionStats: SessionStat[] = sessionAggRows.map((r) => ({
    id: num(r["id"]),
    name: String(r["name"] ?? ""),
    phoneNumber: String(r["phone_number"] ?? ""),
    status: String(r["status"] ?? "disconnected"),
    sandbox: Boolean(r["sandbox"]),
    requests: num(r["requests"]),
    errors: num(r["errors"]),
    messagesSent: num(r["messages_sent"]),
    messagesFailed: num(r["messages_failed"]),
    reconnects: num(r["reconnects"]),
    doctorVerdict: r["doctor_verdict"] ? String(r["doctor_verdict"]) : null,
  }));

  const topRecipients: RecipientStat[] = recipientRows.map((r) => ({
    remoteJid: String(r["remote_jid"] ?? ""),
    count: num(r["count"]),
    failed: num(r["failed"]),
    lastAt: new Date(String(r["last_at"])).toISOString(),
  }));

  const recentFailures: FailureItem[] = [
    ...apiFailRows.map((r) => ({
      kind: "api" as const,
      at: new Date(String(r["created_at"])).toISOString(),
      title: `${r["status"]} ${r["method"]} ${r["route"]}`,
      detail: String(r["error"] ?? "HTTP error"),
      href: `/audit?selected=${r["id"]}`,
    })),
    ...msgFailRows.map((r) => ({
      kind: "message" as const,
      at: new Date(String(r["created_at"])).toISOString(),
      title: `Message #${r["msg_id"]} → ${r["remote_jid"]}`,
      detail: String(r["failed_reason"] ?? "Delivery failed"),
      href: `/sessions/${r["session_id"]}/messages`,
    })),
    ...whFailRows.map((r) => ({
      kind: "webhook" as const,
      at: new Date(String(r["last_attempt_at"])).toISOString(),
      title: `Webhook ${r["event"]} (${r["status_code"] ?? "err"})`,
      detail: `${r["attempts"]} attempts — ${String(r["last_error"] ?? "Failed")}`,
      href: `/sessions/${r["session_id"]}/webhooks`,
    })),
  ]
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 12);

  return {
    range,
    sessionId: scopedId,
    sessions: sessions.map((s) => ({
      id: s.id,
      name: s.name,
      phoneNumber: s.phoneNumber,
      status: s.status,
    })),
    kpis: {
      sessionsTotal: scopedSessions.length,
      sessionsConnected: scopedSessions.filter((s) => s.status === "connected").length,
      sessionsDisconnected: scopedSessions.filter((s) => s.status === "disconnected" || s.status === "logged_out").length,
      sessionsNeedScan: scopedSessions.filter((s) => s.status === "need_scan" || s.status === "connecting").length,
      requestsTotal,
      requests2xx: num(rs["ok2xx"]),
      requests4xx,
      requests5xx,
      errorRate: requestsTotal > 0 ? Math.round(((requests4xx + requests5xx) / requestsTotal) * 1000) / 10 : 0,
      p50Ms: num(rs["p50_ms"]),
      p95Ms: num(rs["p95_ms"]),
      messagesTotal,
      messagesOutbound: num(ms["outbound"]),
      messagesInbound: num(ms["inbound"]),
      messagesDelivered: num(ms["delivered"]),
      messagesFailed,
      messageFailureRate: messagesTotal > 0 ? Math.round((messagesFailed / messagesTotal) * 1000) / 10 : 0,
      webhooksTotal,
      webhooksDelivered,
      webhooksRetrying: num(ws["retrying"]),
      webhooksFailed: num(ws["failed"]),
      webhookSuccessRate: webhooksTotal > 0 ? Math.round((webhooksDelivered / webhooksTotal) * 1000) / 10 : 100,
      webhookAvgMs: num(ws["avg_ms"]),
    },
    requestsSeries,
    messagesSeries,
    topEndpoints,
    sessionStats,
    topRecipients,
    recentFailures,
  };
}
