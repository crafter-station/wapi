import { sql } from "drizzle-orm";
import { currentAccountId, getDb, listSessions } from "@/lib/data";

export type MetricsRange = "24h" | "7d" | "30d";

export function parseRange(raw?: string): MetricsRange {
  if (raw === "7d" || raw === "30d") return raw;
  return "24h";
}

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

type Row = Record<string, unknown>;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function buildBuckets(range: MetricsRange): { key: string; label: string }[] {
  const now = new Date();
  const out: { key: string; label: string }[] = [];
  if (range === "24h") {
    const start = new Date(now);
    start.setUTCMinutes(0, 0, 0);
    start.setUTCHours(start.getUTCHours() - 23);
    for (let i = 0; i < 24; i++) {
      const d = new Date(start.getTime() + i * 3600_000);
      const key = d.toISOString().slice(0, 13); // YYYY-MM-DDTHH
      const label = `${String(d.getUTCHours()).padStart(2, "0")}:00`;
      out.push({ key, label });
    }
  } else {
    const days = range === "7d" ? 7 : 30;
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    start.setUTCDate(start.getUTCDate() - (days - 1));
    for (let i = 0; i < days; i++) {
      const d = new Date(start.getTime() + i * 86400_000);
      const key = d.toISOString().slice(0, 10); // YYYY-MM-DD
      const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
      out.push({ key, label });
    }
  }
  return out;
}

function bucketKey(raw: unknown, range: MetricsRange): string {
  const d = raw instanceof Date ? raw : new Date(String(raw));
  if (Number.isNaN(d.getTime())) return "";
  return range === "24h" ? d.toISOString().slice(0, 13) : d.toISOString().slice(0, 10);
}

export async function getDashboardMetrics(
  range: MetricsRange,
  sessionId?: number,
): Promise<DashboardMetrics> {
  const accountId = await currentAccountId();
  const db = getDb();
  const sessions = await listSessions();
  const validSessionId =
    sessionId && sessions.some((s) => s.id === sessionId) ? sessionId : null;

  const hours = range === "24h" ? 24 : range === "7d" ? 24 * 7 : 24 * 30;
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  const truncUnit = range === "24h" ? "hour" : "day";

  const auditSessionCond = validSessionId
    ? sql`AND session_id = ${validSessionId}`
    : sql``;
  const msgSessionCond = validSessionId
    ? sql`AND m.session_id = ${validSessionId}`
    : sql``;
  const whSessionCond = validSessionId
    ? sql`AND w.session_id = ${validSessionId}`
    : sql``;

  const [
    reqSummaryRows,
    reqSeriesRows,
    msgSummaryRows,
    msgSeriesRows,
    whSummaryRows,
    endpointRows,
    sessionAggRows,
    recipientRows,
    apiFailRows,
    msgFailRows,
    whFailRows,
  ] = await Promise.all([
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
        AND created_at >= ${since}::timestamptz
        ${auditSessionCond}
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT
        date_trunc(${sql.raw(`'${truncUnit}'`)}, created_at AT TIME ZONE 'UTC') AS bucket,
        count(*) FILTER (WHERE status >= 200 AND status < 400)::int AS ok,
        count(*) FILTER (WHERE status >= 400 AND status < 500)::int AS err4xx,
        count(*) FILTER (WHERE status >= 500)::int AS err5xx,
        coalesce(round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p50_ms,
        coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p95_ms
      FROM audit_logs
      WHERE account_id = ${accountId}
        AND created_at >= ${since}::timestamptz
        ${auditSessionCond}
      GROUP BY 1
      ORDER BY 1
    `) as unknown as Promise<Row[]>,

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
        AND m.created_at >= ${since}::timestamptz
        ${msgSessionCond}
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT
        date_trunc(${sql.raw(`'${truncUnit}'`)}, m.created_at AT TIME ZONE 'UTC') AS bucket,
        count(*) FILTER (WHERE m.from_me = true AND m.status <> 'failed')::int AS outbound,
        count(*) FILTER (WHERE m.from_me = false)::int AS inbound,
        count(*) FILTER (WHERE m.status = 'failed')::int AS failed
      FROM messages m
      JOIN whatsapp_sessions s ON s.id = m.session_id
      WHERE s.account_id = ${accountId}
        AND m.created_at >= ${since}::timestamptz
        ${msgSessionCond}
      GROUP BY 1
      ORDER BY 1
    `) as unknown as Promise<Row[]>,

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
        AND w.last_attempt_at >= ${since}::timestamptz
        ${whSessionCond}
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT
        method,
        coalesce(route, path) AS route,
        count(*)::int AS calls,
        count(*) FILTER (WHERE status >= 400)::int AS errors,
        coalesce(round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int, 0) AS p95_ms
      FROM audit_logs
      WHERE account_id = ${accountId}
        AND created_at >= ${since}::timestamptz
        ${auditSessionCond}
      GROUP BY 1, 2
      ORDER BY calls DESC
      LIMIT 12
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT
        s.id,
        s.name,
        s.phone_number,
        s.status,
        s.sandbox,
        coalesce(a.requests, 0)::int AS requests,
        coalesce(a.errors, 0)::int AS errors,
        coalesce(m.sent, 0)::int AS messages_sent,
        coalesce(m.failed, 0)::int AS messages_failed,
        coalesce(l.reconnects, 0)::int AS reconnects,
        d.verdict AS doctor_verdict
      FROM whatsapp_sessions s
      LEFT JOIN (
        SELECT session_id, count(*)::int AS requests, count(*) FILTER (WHERE status >= 400)::int AS errors
        FROM audit_logs
        WHERE account_id = ${accountId} AND created_at >= ${since}::timestamptz
        GROUP BY session_id
      ) a ON a.session_id = s.id
      LEFT JOIN (
        SELECT session_id,
               count(*) FILTER (WHERE from_me = true)::int AS sent,
               count(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM messages
        WHERE created_at >= ${since}::timestamptz
        GROUP BY session_id
      ) m ON m.session_id = s.id
      LEFT JOIN (
        SELECT session_id, count(*) FILTER (WHERE status IN ('disconnected', 'connecting'))::int AS reconnects
        FROM session_logs
        WHERE occurred_at >= ${since}::timestamptz
        GROUP BY session_id
      ) l ON l.session_id = s.id
      LEFT JOIN doctor_runs d ON d.session_id = s.id
      WHERE s.account_id = ${accountId}
      ORDER BY s.id ASC
    `) as unknown as Promise<Row[]>,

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
        AND m.created_at >= ${since}::timestamptz
        ${msgSessionCond}
      GROUP BY m.remote_jid
      ORDER BY count DESC
      LIMIT 8
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT id, method, coalesce(route, path) AS route, status, error, created_at
      FROM audit_logs
      WHERE account_id = ${accountId}
        AND status >= 400
        AND created_at >= ${since}::timestamptz
        ${auditSessionCond}
      ORDER BY created_at DESC
      LIMIT 8
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT m.msg_id, m.session_id, m.remote_jid, m.failed_reason, m.created_at
      FROM messages m
      JOIN whatsapp_sessions s ON s.id = m.session_id
      WHERE s.account_id = ${accountId}
        AND m.status = 'failed'
        AND m.created_at >= ${since}::timestamptz
        ${msgSessionCond}
      ORDER BY m.created_at DESC
      LIMIT 6
    `) as unknown as Promise<Row[]>,

    db.execute(sql`
      SELECT w.session_id, w.event, w.status_code, w.last_error, w.attempts, w.last_attempt_at
      FROM webhook_dispatches w
      JOIN whatsapp_sessions s ON s.id = w.session_id
      WHERE s.account_id = ${accountId}
        AND w.status = 'failed'
        AND w.last_attempt_at >= ${since}::timestamptz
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
  const buckets = buildBuckets(range);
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
    sessionId: validSessionId,
    sessions: sessions.map((s) => ({
      id: s.id,
      name: s.name,
      phoneNumber: s.phoneNumber,
      status: s.status,
    })),
    kpis: {
      sessionsTotal: sessions.length,
      sessionsConnected: sessions.filter((s) => s.status === "connected").length,
      sessionsDisconnected: sessions.filter((s) => s.status === "disconnected" || s.status === "logged_out").length,
      sessionsNeedScan: sessions.filter((s) => s.status === "need_scan" || s.status === "connecting").length,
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
