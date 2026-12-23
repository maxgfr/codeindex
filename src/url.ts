// The URLs a user configures (CODEINDEX_EMBED_URL, CODEINDEX_EMBED_ENDPOINT,
// CODEINDEX_GRAMMARS_URL) may hold credentials: they are sent to that server,
// and shown to nobody.

const NOT_SHOWN = "(an invalid URL, not shown: it may hold credentials)";

/**
 * A URL as it may be printed or written: no user, no password, and no query
 * value or fragment — which of those is a token cannot be told from its name.
 * A URL that holds none of them is returned as it is.
 */
export function maskUrl(url: string): string {
  let u: URL | undefined;
  try {
    u = new URL(url);
  } catch {
    // shown or hidden below, whole
  }
  // `user:pass@host/x` parses, with the scheme `user:` and no host. Where the
  // password ends in what names no host is anybody's guess.
  if (!u?.host) return /[@?#]/.test(decoded(url)) ? NOT_SHOWN : url;
  // So it is where one may still be in the path: `https://proxy/https://user:pass@host/x`,
  // or `https://user:12/34@host/x`, whose password reads as a port and a path.
  const port = /^[^/\\?#]*:\d*[/\\?#]/.test(url.replace(/^[a-z][\w+.-]*:[/\\]*/i, ""));
  if (/:[^/]*@/.test(decoded(u.pathname)) || (port && decoded(u.pathname + u.search + u.hash).includes("@"))) return NOT_SHOWN;
  if (!u.username && !u.password && !u.search && !u.hash) return url;
  if (u.username || u.password) u.username = "***";
  u.password = "";
  if (u.search) u.search = u.search.slice(1).split("&").map((p) => (p.includes("=") ? p.slice(0, p.indexOf("=") + 1) : "") + "***").join("&");
  if (u.hash) u.hash = "***";
  return u.href;
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part; // a bare `%`, meant as itself
  }
}

function invalid(url: string): Error {
  return new Error(`not a valid URL: ${maskUrl(url)}`);
}

/**
 * `fetch` for a URL that may hold `user:password@`, which fetch refuses with a
 * message repeating it: they go out as an `Authorization: Basic` header, unless
 * the caller sets one of its own.
 */
export async function fetchUrl(url: string, init: RequestInit): Promise<Response> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw invalid(url);
  }
  // `localhost:8756` and `user:pass@host` have what precedes the colon for a
  // scheme: fetch's own message does not say so.
  if (!u.host && u.protocol !== "data:") throw invalid(url);
  if (!u.username && !u.password) return fetch(url, init);
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Basic ${Buffer.from(`${decoded(u.username)}:${decoded(u.password)}`).toString("base64")}`);
  }
  u.username = "";
  u.password = "";
  return fetch(u.href, { ...init, headers });
}
