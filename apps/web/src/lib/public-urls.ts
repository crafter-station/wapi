/**
 * Public URL of `wapi-api`, resolved at request time from the container environment.
 *
 * Keeps links, curl examples, and docs pointing at the self-hosted API when `API_PUBLIC_URL`
 * (or `PUBLIC_URL` / `NEXT_PUBLIC_API_URL`) is configured, falling back to the hosted default.
 */
export function getApiPublicUrl(): string {
  return (
    process.env["API_PUBLIC_URL"] ||
    process.env["PUBLIC_URL"] ||
    process.env["NEXT_PUBLIC_API_URL"] ||
    "https://api.wapi.crafter.run"
  ).replace(/\/+$/, "");
}
