import { currentAccountId } from "@/lib/data";
import { getDashboardMetrics } from "@/lib/metrics";
import { createMetricsGetHandler } from "@/lib/metrics-route";

export const dynamic = "force-dynamic";

/**
 * The dashboard's numbers as JSON.
 *
 * Signed in with Clerk, scoped to the caller's own sessions, and the only place the filter's
 * 400-versus-404 distinction can be answered with a status code.
 */
export const GET = createMetricsGetHandler({
  isAuthenticated: async () => {
    try {
      await currentAccountId();
      return true;
    } catch {
      return false;
    }
  },
  load: (range, sessionId) => getDashboardMetrics(range, sessionId),
});
