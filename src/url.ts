// The URLs a user configures (CODEINDEX_EMBED_URL, CODEINDEX_EMBED_ENDPOINT,
// CODEINDEX_GRAMMARS_URL) may hold credentials: they are sent to that server,
// and shown to nobody.

/**
 * A URL as it may be printed or written: no user, no password, and no query
 * value or fragment — which of those is a token cannot be told from its name.
 * A URL that holds none of them is returned as it is.
 */
export function maskUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    // Where the password ends in a string that is no URL is anybody's guess.
    return /[@?#]/.test(url) ? "(an invalid URL, not shown: it may hold credentials)" : url;
  }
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
    throw new Error(`not a valid URL: ${maskUrl(url)}`);
  }
  if (!u.username && !u.password) return fetch(url, init);
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Basic ${Buffer.from(`${decoded(u.username)}:${decoded(u.password)}`).toString("base64")}`);
  }
  u.username = "";
  u.password = "";
  return fetch(u.href, { ...init, headers });
}
