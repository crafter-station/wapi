import { describe, expect, test } from "bun:test";
import type { DashboardMetrics } from "./metrics";
import { MetricsScopeError } from "./metrics-core";
import { createMetricsGetHandler } from "./metrics-route";

const emptyMetrics = { range: "24h", sessionId: null } as unknown as DashboardMetrics;

function harness(
  options: {
    authenticated?: boolean;
    loadError?: Error;
  } = {},
) {
  const loaded: { range: string; sessionId: number | null }[] = [];
  const handler = createMetricsGetHandler({
    isAuthenticated: async () => options.authenticated ?? true,
    load: async (range, sessionId) => {
      loaded.push({ range, sessionId });
      if (options.loadError) throw options.loadError;
      return { ...emptyMetrics, range, sessionId };
    },
  });

  return { handler, loaded };
}

function request(path: string) {
  return new Request(`http://localhost${path}`);
}

describe("GET /api/metrics", () => {
  test("no filter means every session", async () => {
    const { handler, loaded } = harness();

    const response = await handler(request("/api/metrics"));

    expect(response.status).toBe(200);
    expect(loaded).toEqual([{ range: "24h", sessionId: null }]);
  });

  test("a blank filter is a bad request, not every session", async () => {
    const { handler, loaded } = harness();

    const response = await handler(request("/api/metrics?session="));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid session filter" });
    expect(loaded).toHaveLength(0);
  });

  test("a repeated filter is a bad request", async () => {
    const { handler, loaded } = harness();

    const response = await handler(request("/api/metrics?session=1&session=2"));

    expect(response.status).toBe(400);
    expect(loaded).toHaveLength(0);
  });

  test("non-numeric, zero and negative filters are bad requests", async () => {
    const { handler, loaded } = harness();

    for (const value of ["abc", "1.5", "7abc", "0", "-1", "1e3", "9999999999999"]) {
      const response = await handler(
        request(`/api/metrics?session=${encodeURIComponent(value)}`),
      );
      expect(response.status).toBe(400);
    }

    expect(loaded).toHaveLength(0);
  });

  test("a session this account does not own is 404", async () => {
    const { handler } = harness({
      loadError: new MetricsScopeError(404, "session not found"),
    });

    const response = await handler(request("/api/metrics?session=42"));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "session not found" });
  });

  test("a valid filter is passed through with the range", async () => {
    const { handler, loaded } = harness();

    const response = await handler(request("/api/metrics?session=7&range=7d"));

    expect(response.status).toBe(200);
    expect(loaded).toEqual([{ range: "7d", sessionId: 7 }]);
  });

  test("an unknown range falls back to the default window", async () => {
    const { handler, loaded } = harness();

    await handler(request("/api/metrics?range=90d"));

    expect(loaded[0]?.range).toBe("24h");
  });

  test("an unauthenticated request is 401 and loads nothing", async () => {
    const { handler, loaded } = harness({ authenticated: false });

    const response = await handler(request("/api/metrics?session=1"));

    expect(response.status).toBe(401);
    expect(loaded).toHaveLength(0);
  });
});
