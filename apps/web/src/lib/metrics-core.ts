/**
 * Dashboard metrics that do not touch the database.
 *
 * Kept apart from `metrics.ts` so the validation, the reporting window and the chart buckets can be
 * unit tested without a database, an authenticated Clerk session or a Next server runtime.
 */

export type MetricsRange = "24h" | "7d" | "30d";

export function parseRange(raw?: string): MetricsRange {
  if (raw === "7d" || raw === "30d") return raw;
  return "24h";
}

/**
 * A rejected dashboard scope.
 *
 * Carries the status the page should answer with, so an unusable `?session=` is refused rather
 * than quietly dropped. Dropping it would render every session's numbers under a link that says
 * one session.
 */
export class MetricsScopeError extends Error {
  constructor(
    readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
    this.name = "MetricsScopeError";
  }
}

/** `?session=` → a candidate id. Absent means every session; present must be one positive integer. */
export function parseSessionFilter(raw?: string | string[] | null): number | null {
  if (raw === undefined || raw === null) return null;
  // `?session=1&session=2` arrives as an array; anything that is not one string is malformed.
  // A present but blank value is malformed too: `?session=` must not quietly mean "every session".
  if (typeof raw !== "string") throw new MetricsScopeError(400, "invalid session filter");
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,9}$/.test(trimmed)) throw new MetricsScopeError(400, "invalid session filter");
  return Number(trimmed);
}

/**
 * Narrow a requested session id to one this account owns.
 *
 * `owned` comes from the account-scoped session list, so membership is the authorization check.
 * Returns `null` for "every session"; throws for a malformed id or one that belongs to somebody
 * else (or to nobody).
 */
export function resolveSessionScope(
  owned: readonly { id: number }[],
  requested?: number | null,
): number | null {
  if (requested === undefined || requested === null) return null;
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new MetricsScopeError(400, "invalid session filter");
  }
  if (!owned.some((s) => s.id === requested)) {
    throw new MetricsScopeError(404, "session not found");
  }
  return requested;
}

export type MetricsBucket = { key: string; label: string };

/**
 * The reporting window.
 *
 * One pair of UTC boundaries serves every query and both charts: `from` is the start of the
 * earliest bucket and `to` the start of the bucket after the last one, so no chart point covers a
 * partial interval and the KPIs count exactly what the bars show.
 */
export type MetricsWindow = {
  buckets: MetricsBucket[];
  from: Date;
  to: Date;
  /** `to_char` format matching {@link bucketKey}. */
  format: string;
};

export function buildWindow(range: MetricsRange, now: Date = new Date()): MetricsWindow {
  const buckets: MetricsBucket[] = [];

  if (range === "24h") {
    const from = new Date(now);
    from.setUTCMinutes(0, 0, 0);
    from.setUTCHours(from.getUTCHours() - 23);
    for (let i = 0; i < 24; i++) {
      const d = new Date(from.getTime() + i * 3600_000);
      const hour = String(d.getUTCHours()).padStart(2, "0");
      buckets.push({ key: d.toISOString().slice(0, 13), label: `${hour}:00` });
    }
    return {
      buckets,
      from,
      to: new Date(from.getTime() + 24 * 3600_000),
      format: 'YYYY-MM-DD"T"HH24',
    };
  }

  const days = range === "7d" ? 7 : 30;
  const from = new Date(now);
  from.setUTCHours(0, 0, 0, 0);
  from.setUTCDate(from.getUTCDate() - (days - 1));
  for (let i = 0; i < days; i++) {
    const d = new Date(from.getTime() + i * 86400_000);
    buckets.push({
      key: d.toISOString().slice(0, 10),
      label: d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
    });
  }
  return { buckets, from, to: new Date(from.getTime() + days * 86400_000), format: "YYYY-MM-DD" };
}

/**
 * Chart bucket key for one SQL row.
 *
 * The queries format their bucket with `to_char` in UTC rather than returning a `timestamp`, so a
 * key is a string comparison on both sides and no driver- or host-specific timezone conversion can
 * shift a bar into the neighbouring bucket.
 */
export function bucketKey(raw: unknown, range: MetricsRange): string {
  if (typeof raw === "string") {
    const normalized = raw.trim().replace(" ", "T");
    return range === "24h" ? normalized.slice(0, 13) : normalized.slice(0, 10);
  }
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return range === "24h" ? raw.toISOString().slice(0, 13) : raw.toISOString().slice(0, 10);
  }
  return "";
}

/** Queries per dashboard render running at once. */
export const QUERY_CONCURRENCY = 4;

/**
 * Run tasks with a bounded number in flight, preserving order.
 *
 * A dashboard render issues eleven queries against a pool of four connections; handing them all to
 * `Promise.all` just moves the queue into the pool, where a slow query holds a connection nobody
 * else can see.
 */
export async function runBounded<T>(
  tasks: readonly (() => Promise<T>)[],
  limit = QUERY_CONCURRENCY,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]!();
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}
