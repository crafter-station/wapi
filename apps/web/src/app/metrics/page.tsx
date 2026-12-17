import Link from "next/link";
import { notFound } from "next/navigation";
import { AppNav } from "@/components/app-nav";
import { LatencyChart, MessagesChart, RequestsChart } from "@/components/metrics-charts";
import {
  type DashboardMetrics,
  MetricsScopeError,
  getDashboardMetrics,
  parseRange,
  parseSessionFilter,
  type MetricsRange,
} from "@/lib/metrics";

export const dynamic = "force-dynamic";

type Params = {
  range?: string;
  // Next hands back an array when the query repeats the parameter.
  session?: string | string[];
};

function fmtTime(iso: string) {
  return iso.replace("T", " ").slice(0, 16);
}

/**
 * A filter the page cannot use.
 *
 * Rendered instead of the dashboard, and never as "every session": a bookmark or a hand-edited URL
 * that carries something other than one numeric id says so. `GET /api/metrics` answers the same
 * case with a 400, which is the status a page component cannot set.
 */
function InvalidFilter({ message }: { message: string }) {
  return (
    <>
      <AppNav active="metrics" />
      <main className="shell py-12">
        <p className="kicker">Metrics</p>
        <h1 className="title mt-3">
          That <em>filter is not valid.</em>
        </h1>
        <p className="lede mt-4 max-w-[600px]">
          {message}. Open the dashboard without a filter to pick a session from the list.
        </p>
        <Link href="/metrics" className="btn btn-primary mt-6 inline-flex min-h-11">
          Back to all sessions
        </Link>
      </main>
    </>
  );
}

export default async function MetricsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  const range = parseRange(sp.range);

  let sessionId: number | null;
  try {
    // Blank, repeated or non-numeric values are refused here rather than widened to every session.
    sessionId = parseSessionFilter(sp.session);
  } catch (err) {
    if (err instanceof MetricsScopeError) return <InvalidFilter message={err.message} />;
    throw err;
  }

  let data: DashboardMetrics;
  try {
    data = await getDashboardMetrics(range, sessionId);
  } catch (err) {
    // A session this account does not own is a missing resource; malformed filters stopped above.
    if (err instanceof MetricsScopeError && err.status === 404) notFound();
    throw err;
  }

  const hrefFor = (nextRange: MetricsRange, nextSession: number | null) => {
    const q = new URLSearchParams();
    q.set("range", nextRange);
    if (nextSession) q.set("session", String(nextSession));
    return `/metrics?${q.toString()}`;
  };

  const { kpis } = data;

  return (
    <>
      <AppNav active="metrics" />
      <main className="shell py-12">
        <header className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <p className="kicker">Metrics</p>
            <h1 className="title mt-3">
              Traffic, <em>delivery and health.</em>
            </h1>
            <p className="lede mt-4 max-w-[600px]">
              Aggregated live from audit logs, messages, webhook dispatches and session lifecycle events.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Time range selector */}
            <div className="inline-flex rounded-[var(--radius)] border border-[var(--border)] p-1 text-[0.8rem]">
              {(["24h", "7d", "30d"] as const).map((r) => (
                <Link
                  key={r}
                  href={hrefFor(r, data.sessionId)}
                  className={
                    range === r
                      ? "rounded-[calc(var(--radius)-4px)] bg-[var(--foreground)] px-3 py-1.5 font-medium text-[var(--background)]"
                      : "px-3 py-1.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                  }
                >
                  {r}
                </Link>
              ))}
            </div>

            {/* Session filter */}
            <div className="inline-flex flex-wrap items-center gap-1 rounded-[var(--radius)] border border-[var(--border)] p-1 text-[0.8rem]">
              <Link
                href={hrefFor(range, null)}
                className={
                  data.sessionId === null
                    ? "rounded-[calc(var(--radius)-4px)] bg-[var(--muted)] px-3 py-1.5 font-medium text-[var(--foreground)]"
                    : "px-3 py-1.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                }
              >
                All sessions
              </Link>
              {data.sessions.map((s) => (
                <Link
                  key={s.id}
                  href={hrefFor(range, s.id)}
                  className={
                    data.sessionId === s.id
                      ? "rounded-[calc(var(--radius)-4px)] bg-[var(--muted)] px-3 py-1.5 font-medium text-[var(--foreground)]"
                      : "px-3 py-1.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                  }
                >
                  {s.name}
                </Link>
              ))}
            </div>
          </div>
        </header>

        {/* KPI strip */}
        <section className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="card relative overflow-hidden p-5">
            <span
              aria-hidden="true"
              className={`absolute left-0 top-5 h-8 w-[3px] rounded-r-full ${
                kpis.sessionsDisconnected > 0
                  ? "bg-[var(--destructive)]"
                  : kpis.sessionsConnected > 0
                    ? "bg-[var(--foreground)]"
                    : "bg-[var(--muted-foreground)] opacity-50"
              }`}
            />
            <p className="kicker">Sessions</p>
            <p className="mt-3 text-3xl font-semibold tracking-tight font-mono">
              {kpis.sessionsConnected}
              <span className="text-lg font-normal text-[var(--muted-foreground)]">/{kpis.sessionsTotal}</span>
            </p>
            <p className="mt-2 text-[0.8rem] text-[var(--muted-foreground)]">
              {kpis.sessionsDisconnected > 0
                ? `${kpis.sessionsDisconnected} disconnected`
                : kpis.sessionsNeedScan > 0
                  ? `${kpis.sessionsNeedScan} awaiting scan`
                  : "All connected"}
            </p>
          </div>

          <div className="card relative overflow-hidden p-5">
            <span
              aria-hidden="true"
              className={`absolute left-0 top-5 h-8 w-[3px] rounded-r-full ${
                kpis.errorRate > 5
                  ? "bg-[var(--destructive)]"
                  : kpis.requestsTotal > 0
                    ? "bg-[var(--foreground)]"
                    : "bg-[var(--muted-foreground)] opacity-50"
              }`}
            />
            <p className="kicker">API requests ({range})</p>
            <p className="mt-3 text-3xl font-semibold tracking-tight font-mono">
              {kpis.requestsTotal.toLocaleString()}
            </p>
            <p className="mt-2 text-[0.8rem] text-[var(--muted-foreground)]">
              <span className={kpis.errorRate > 5 ? "text-[var(--destructive)] font-medium" : ""}>
                {kpis.errorRate}% errors
              </span>
              {" · "}p50 {kpis.p50Ms}ms · p95 {kpis.p95Ms}ms
            </p>
          </div>

          <div className="card relative overflow-hidden p-5">
            <span
              aria-hidden="true"
              className={`absolute left-0 top-5 h-8 w-[3px] rounded-r-full ${
                kpis.messagesFailed > 0
                  ? "bg-[var(--destructive)]"
                  : kpis.messagesTotal > 0
                    ? "bg-[var(--foreground)]"
                    : "bg-[var(--muted-foreground)] opacity-50"
              }`}
            />
            <p className="kicker">Messages ({range})</p>
            <p className="mt-3 text-3xl font-semibold tracking-tight font-mono">
              {kpis.messagesTotal.toLocaleString()}
            </p>
            <p className="mt-2 text-[0.8rem] text-[var(--muted-foreground)]">
              {kpis.messagesOutbound} out · {kpis.messagesInbound} in
              {kpis.messagesFailed > 0 && (
                <span className="text-[var(--destructive)] font-medium"> · {kpis.messagesFailed} failed</span>
              )}
            </p>
          </div>

          <div className="card relative overflow-hidden p-5">
            <span
              aria-hidden="true"
              className={`absolute left-0 top-5 h-8 w-[3px] rounded-r-full ${
                kpis.webhooksFailed > 0
                  ? "bg-[var(--destructive)]"
                  : kpis.webhooksTotal > 0
                    ? "bg-[var(--foreground)]"
                    : "bg-[var(--muted-foreground)] opacity-50"
              }`}
            />
            <p className="kicker">Webhooks ({range})</p>
            <p className="mt-3 text-3xl font-semibold tracking-tight font-mono">
              {kpis.webhooksTotal > 0 ? `${kpis.webhookSuccessRate}%` : "—"}
            </p>
            <p className="mt-2 text-[0.8rem] text-[var(--muted-foreground)]">
              {kpis.webhooksTotal > 0
                ? `${kpis.webhooksDelivered}/${kpis.webhooksTotal} delivered · avg ${kpis.webhookAvgMs}ms`
                : "No webhook dispatches yet"}
            </p>
          </div>
        </section>

        {/* Time-series charts */}
        <section className="mt-8 grid gap-6 lg:grid-cols-2">
          <RequestsChart data={data.requestsSeries} />
          <MessagesChart data={data.messagesSeries} />
        </section>

        <section className="mt-6">
          <LatencyChart data={data.requestsSeries} />
        </section>

        {/* Breakdowns: Sessions + Top endpoints */}
        <section className="mt-8 grid gap-6 lg:grid-cols-2">
          <div className="card p-5">
            <div className="flex items-baseline justify-between">
              <p className="kicker">Per-session health</p>
              <Link href="/sessions" className="text-[0.8rem] text-[var(--muted-foreground)] hover:text-[var(--foreground)]">
                Manage →
              </Link>
            </div>
            {data.sessionStats.length === 0 ? (
              <p className="mt-4 text-[0.85rem] text-[var(--muted-foreground)]">No sessions yet.</p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-[0.82rem]">
                  <thead className="border-b border-[var(--border)] text-[0.72rem] uppercase tracking-wider text-[var(--muted-foreground)]">
                    <tr>
                      <th className="pb-2 pr-3 font-medium">Session</th>
                      <th className="pb-2 pr-3 font-medium">State</th>
                      <th className="pb-2 pr-3 text-right font-medium">Reqs</th>
                      <th className="pb-2 pr-3 text-right font-medium">Msgs</th>
                      <th className="pb-2 text-right font-medium">Reconnects</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {data.sessionStats.map((s) => (
                      <tr key={s.id}>
                        <td className="py-2.5 pr-3">
                          <Link href={`/sessions/${s.id}`} className="font-medium hover:underline">
                            {s.name}
                          </Link>
                          <div className="code text-[0.75rem] text-[var(--muted-foreground)]">{s.phoneNumber}</div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[0.78rem]">
                          <span className={s.status === "connected" ? "font-medium" : "text-[var(--muted-foreground)]"}>
                            {s.status}
                          </span>
                          {s.doctorVerdict && (
                            <div className="text-[0.7rem] text-[var(--muted-foreground)]">
                              doctor: {s.doctorVerdict}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono">
                          {s.requests}
                          {s.errors > 0 && <span className="text-[var(--destructive)]"> ({s.errors})</span>}
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono">
                          {s.messagesSent}
                          {s.messagesFailed > 0 && <span className="text-[var(--destructive)]"> ({s.messagesFailed})</span>}
                        </td>
                        <td className="py-2.5 text-right font-mono text-[var(--muted-foreground)]">{s.reconnects}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card p-5">
            <div className="flex items-baseline justify-between">
              <p className="kicker">Top endpoints ({range})</p>
              <Link href="/audit" className="text-[0.8rem] text-[var(--muted-foreground)] hover:text-[var(--foreground)]">
                Audit log →
              </Link>
            </div>
            {data.topEndpoints.length === 0 ? (
              <p className="mt-4 text-[0.85rem] text-[var(--muted-foreground)]">No API calls in this window.</p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-[0.82rem]">
                  <thead className="border-b border-[var(--border)] text-[0.72rem] uppercase tracking-wider text-[var(--muted-foreground)]">
                    <tr>
                      <th className="pb-2 pr-3 font-medium">Endpoint</th>
                      <th className="pb-2 pr-3 text-right font-medium">Calls</th>
                      <th className="pb-2 pr-3 text-right font-medium">Err %</th>
                      <th className="pb-2 text-right font-medium">p95</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {data.topEndpoints.map((ep) => (
                      <tr key={`${ep.method}:${ep.route}`}>
                        <td className="py-2 pr-3 font-mono text-[0.78rem]">
                          <span className="mr-1.5 text-[var(--muted-foreground)]">{ep.method}</span>
                          <Link
                            href={`/audit?route=${encodeURIComponent(ep.route)}`}
                            className="hover:underline"
                          >
                            {ep.route}
                          </Link>
                        </td>
                        <td className="py-2 pr-3 text-right font-mono">{ep.calls}</td>
                        <td
                          className={`py-2 pr-3 text-right font-mono ${
                            ep.errorRate > 0 ? "text-[var(--destructive)]" : "text-[var(--muted-foreground)]"
                          }`}
                        >
                          {ep.errorRate}%
                        </td>
                        <td className="py-2 text-right font-mono text-[var(--muted-foreground)]">{ep.p95Ms}ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        {/* Bottom row: Top recipients + Recent failures */}
        <section className="mt-6 grid gap-6 lg:grid-cols-2">
          <div className="card p-5">
            <p className="kicker">Top outbound recipients ({range})</p>
            {data.topRecipients.length === 0 ? (
              <p className="mt-4 text-[0.85rem] text-[var(--muted-foreground)]">No outbound messages in this window.</p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-[0.82rem]">
                  <thead className="border-b border-[var(--border)] text-[0.72rem] uppercase tracking-wider text-[var(--muted-foreground)]">
                    <tr>
                      <th className="pb-2 pr-3 font-medium">Recipient JID</th>
                      <th className="pb-2 pr-3 text-right font-medium">Sent</th>
                      <th className="pb-2 pr-3 text-right font-medium">Failed</th>
                      <th className="pb-2 text-right font-medium">Last</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {data.topRecipients.map((r) => (
                      <tr key={r.remoteJid}>
                        <td className="py-2 pr-3 font-mono text-[0.78rem] truncate max-w-[220px]">{r.remoteJid}</td>
                        <td className="py-2 pr-3 text-right font-mono">{r.count}</td>
                        <td
                          className={`py-2 pr-3 text-right font-mono ${
                            r.failed > 0 ? "text-[var(--destructive)]" : "text-[var(--muted-foreground)]"
                          }`}
                        >
                          {r.failed}
                        </td>
                        <td className="py-2 text-right font-mono text-[0.75rem] text-[var(--muted-foreground)]">
                          {fmtTime(r.lastAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card p-5">
            <p className="kicker">Recent failures ({range})</p>
            {data.recentFailures.length === 0 ? (
              <p className="mt-4 text-[0.85rem] text-[var(--muted-foreground)]">No failures recorded in this window.</p>
            ) : (
              <ul className="mt-4 divide-y divide-[var(--border)] text-[0.82rem]">
                {data.recentFailures.map((f, idx) => (
                  <li key={`${f.kind}-${f.at}-${idx}`} className="py-2.5">
                    <div className="flex items-baseline justify-between gap-3">
                      <Link href={f.href} className="font-mono text-[0.78rem] text-[var(--destructive)] hover:underline truncate">
                        [{f.kind}] {f.title}
                      </Link>
                      <span className="shrink-0 font-mono text-[0.72rem] text-[var(--muted-foreground)]">
                        {fmtTime(f.at)}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[0.78rem] text-[var(--muted-foreground)]">{f.detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </main>
    </>
  );
}
