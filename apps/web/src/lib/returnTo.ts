// Where to send someone once they have logged in: `/auth?next=/some/page`.

/** The path if it stays inside this app, otherwise null: `next` comes from the address bar. */
export function safeReturnPath(value: string | null): string | null {
  if (!value?.startsWith("/")) return null;
  const url = new URL(value, window.location.origin);
  // "//host" leaves the app, including one left over after "/..//host" is normalised.
  if (url.origin !== window.location.origin || url.pathname.startsWith("//")) return null;
  if (url.pathname === "/" || url.pathname === "/auth") return null;
  return url.pathname + url.search + url.hash;
}

/** The login page, set to come back to `next`, or to the page that is open now. */
export function loginPath(next?: string): string {
  const here = safeReturnPath(next ?? window.location.pathname + window.location.search + window.location.hash);
  return here ? `/auth?next=${encodeURIComponent(here)}` : "/auth";
}

export function requestedReturnPath(): string | null {
  return safeReturnPath(new URLSearchParams(window.location.search).get("next"));
}
