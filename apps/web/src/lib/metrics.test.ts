import { describe, expect, test } from "bun:test";
import {
  MetricsScopeError,
  bucketKey,
  buildWindow,
  parseRange,
  parseSessionFilter,
  resolveSessionScope,
  runBounded,
} from "./metrics-core";

const owned = [{ id: 3 }, { id: 7 }];

function scopeError(fn: () => unknown): MetricsScopeError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MetricsScopeError);
    return err as MetricsScopeError;
  }
  throw new Error("expected a MetricsScopeError");
}

describe("parseRange", () => {
  test("accepts the three ranges and defaults everything else to 24h", () => {
    expect(parseRange("24h")).toBe("24h");
    expect(parseRange("7d")).toBe("7d");
    expect(parseRange("30d")).toBe("30d");
    expect(parseRange("90d")).toBe("24h");
    expect(parseRange(undefined)).toBe("24h");
  });
});

describe("parseSessionFilter", () => {
  test("absent means every session", () => {
    expect(parseSessionFilter(undefined)).toBeNull();
    expect(parseSessionFilter(null)).toBeNull();
  });

  test("a present but blank filter is malformed, not every session", () => {
    for (const value of ["", "   "]) {
      expect(scopeError(() => parseSessionFilter(value)).status).toBe(400);
    }
  });

  test("accepts a plain positive integer", () => {
    expect(parseSessionFilter("7")).toBe(7);
    expect(parseSessionFilter(" 12 ")).toBe(12);
  });

  test("rejects a repeated parameter instead of crashing on it", () => {
    expect(scopeError(() => parseSessionFilter(["1", "2"])).status).toBe(400);
  });

  test("rejects values Number() would silently mangle", () => {
    for (const value of ["0", "-1", "1.5", "abc", "7abc", "1e3", "0x10", "9999999999999"]) {
      expect(scopeError(() => parseSessionFilter(value)).status).toBe(400);
    }
  });
});

describe("resolveSessionScope", () => {
  test("no filter means every session", () => {
    expect(resolveSessionScope(owned)).toBeNull();
    expect(resolveSessionScope(owned, null)).toBeNull();
  });

  test("keeps a session this account owns", () => {
    expect(resolveSessionScope(owned, 7)).toBe(7);
  });

  test("refuses a session this account does not own instead of widening", () => {
    expect(scopeError(() => resolveSessionScope(owned, 8)).status).toBe(404);
    expect(scopeError(() => resolveSessionScope([], 7)).status).toBe(404);
  });

  test("refuses non-integer and non-positive ids", () => {
    for (const value of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(scopeError(() => resolveSessionScope(owned, value)).status).toBe(400);
    }
  });
});

describe("buildWindow", () => {
  const now = new Date("2026-12-17T13:47:31.250Z");

  test("24h gives 24 UTC hours ending with the current one", () => {
    const { buckets, from, to, format } = buildWindow("24h", now);
    expect(buckets).toHaveLength(24);
    expect(buckets[0]!.key).toBe("2026-12-16T14");
    expect(buckets[23]!.key).toBe("2026-12-17T13");
    expect(format).toBe('YYYY-MM-DD"T"HH24');
    // Boundaries sit on bucket edges, so the first and last bars are whole intervals.
    expect(from.toISOString()).toBe("2026-12-16T14:00:00.000Z");
    expect(to.toISOString()).toBe("2026-12-17T14:00:00.000Z");
  });

  test("7d and 30d give whole UTC days", () => {
    const week = buildWindow("7d", now);
    expect(week.buckets).toHaveLength(7);
    expect(week.buckets[0]!.key).toBe("2026-12-11");
    expect(week.buckets[6]!.key).toBe("2026-12-17");
    expect(week.from.toISOString()).toBe("2026-12-11T00:00:00.000Z");
    expect(week.to.toISOString()).toBe("2026-12-18T00:00:00.000Z");
    expect(week.format).toBe("YYYY-MM-DD");

    const month = buildWindow("30d", now);
    expect(month.buckets).toHaveLength(30);
    expect(month.buckets[0]!.key).toBe("2026-11-18");
    expect(month.to.toISOString()).toBe("2026-12-18T00:00:00.000Z");
  });

  test("bounds cover exactly the buckets, with no partial leading interval", () => {
    for (const range of ["24h", "7d", "30d"] as const) {
      const { buckets, from, to } = buildWindow(range, now);
      const step = Number(to.getTime() - from.getTime()) / buckets.length;
      expect(Number.isInteger(step)).toBe(true);
      expect(buckets[0]!.key).toBe(bucketKey(from, range));
      for (let i = 0; i < buckets.length; i++) {
        expect(bucketKey(new Date(from.getTime() + i * step), range)).toBe(buckets[i]!.key);
      }
    }
  });
});

describe("bucketKey", () => {
  test("matches to_char output for both ranges", () => {
    expect(bucketKey("2026-12-17T13", "24h")).toBe("2026-12-17T13");
    expect(bucketKey("2026-12-17 13", "24h")).toBe("2026-12-17T13");
    expect(bucketKey("2026-12-17", "7d")).toBe("2026-12-17");
    expect(bucketKey("2026-12-17", "30d")).toBe("2026-12-17");
  });

  test("normalises Date values through UTC", () => {
    expect(bucketKey(new Date("2026-12-17T23:30:00Z"), "24h")).toBe("2026-12-17T23");
    expect(bucketKey(new Date("2026-12-17T23:30:00Z"), "7d")).toBe("2026-12-17");
  });

  test("ignores values that are not timestamps", () => {
    expect(bucketKey(null, "24h")).toBe("");
    expect(bucketKey(new Date("nope"), "24h")).toBe("");
  });
});

describe("runBounded", () => {
  test("preserves order and never exceeds the limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const tasks = Array.from({ length: 11 }, (_, i) => async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return i;
    });

    const results = await runBounded(tasks, 3);

    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  test("runs everything even when there are more tasks than workers", async () => {
    const seen: number[] = [];
    await runBounded(
      Array.from({ length: 9 }, (_, i) => async () => {
        seen.push(i);
      }),
      2,
    );
    expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
});
