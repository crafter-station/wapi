/**
 * Public URLs of `wapi-api` and of this web app, resolved at request time from the container
 * environment.
 *
 * Read on every render, never at module scope: the image is built once and deployed with whatever
 * environment the operator has, so a module-level constant would bake the build machine's value
 * into the prerendered HTML. Pages that print these URLs therefore opt into dynamic rendering.
 */

const DEFAULT_API_URL = "https://api.wapi.crafter.run";
const DEFAULT_WEB_URL = "https://wapi.crafter.run";

/**
 * Normalise one configured base URL.
 *
 * `http:` is kept on purpose: self-hosted installs commonly sit on plain HTTP behind a private
 * network, and refusing that would break the deployments this variable exists for. Everything else
 * — `javascript:`, `file:`, unparsable strings, URLs carrying userinfo — is rejected, because these
 * values end up in `href` attributes and in copy-pasteable curl examples.
 */
function normalize(raw: string | undefined, fallback: string, name: string): string {
  const candidate = raw?.trim();
  if (!candidate) return fallback;

  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`unsupported protocol ${url.protocol}`);
    }
    if (url.username !== "" || url.password !== "") throw new Error("embedded credentials");
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    console.warn(`[public-urls] ignoring invalid ${name}; falling back to ${fallback}`);
    return fallback;
  }
}

/** Base URL of the API, for links, curl examples and the generated reference. */
export function getApiPublicUrl(): string {
  return normalize(
    process.env["API_PUBLIC_URL"] ?? process.env["PUBLIC_URL"] ?? process.env["NEXT_PUBLIC_API_URL"],
    DEFAULT_API_URL,
    "API_PUBLIC_URL",
  );
}

/** Base URL of this web app, for canonical links in `llms.txt`. */
export function getWebPublicUrl(): string {
  return normalize(process.env["WEB_PUBLIC_URL"], DEFAULT_WEB_URL, "WEB_PUBLIC_URL");
}
