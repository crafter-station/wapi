import type { DashboardMetrics } from "./metrics";
import {
  type MetricsRange,
  MetricsScopeError,
  parseRange,
  parseSessionFilter,
} from "./metrics-core";

export type MetricsRouteDependencies = {
  /** Whether the request carries a signed-in account. */
  isAuthenticated: () => Promise<boolean>;
  load: (
    range: MetricsRange,
    sessionId: number | null,
  ) => Promise<DashboardMetrics>;
};

function json(body: unknown, status: number) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * `GET /api/metrics` — the dashboard's numbers, with the filter errors the page cannot express.
 *
 * A page component can only answer 200 or `notFound()`, so the two distinctions live here: a
 * filter that cannot be parsed is a bad request (400) and a session the account does not own is a
 * missing resource (404). Neither ever widens to every session.
 */
export function createMetricsGetHandler(deps: MetricsRouteDependencies) {
  return async function GET(request: Request): Promise<Response> {
    if (!(await deps.isAuthenticated())) {
      return json({ error: "Unauthorized" }, 401);
    }

    const url = new URL(request.url);
    const sessionParams = url.searchParams.getAll("session");

    let sessionId: number | null;
    try {
      // Repeated parameters arrive as a list; `parseSessionFilter` refuses anything but one id.
      sessionId = parseSessionFilter(
        sessionParams.length > 1 ? sessionParams : (sessionParams[0] ?? null),
      );
    } catch (error) {
      if (error instanceof MetricsScopeError) {
        return json({ error: error.message }, error.status);
      }
      throw error;
    }

    try {
      const data = await deps.load(
        parseRange(url.searchParams.get("range") ?? undefined),
        sessionId,
      );
      return json(data, 200);
    } catch (error) {
      if (error instanceof MetricsScopeError) {
        return json({ error: error.message }, error.status);
      }
      throw error;
    }
  };
}
