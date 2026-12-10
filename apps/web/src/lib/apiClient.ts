import { clearCurrentUser } from "./auth";
import { supabase } from "./supabaseClient";

// Falls back to "" (relative URL) rather than "http://localhost:8080" so
// requests go through Next.js's own /api/* rewrite proxy (next.config.js)
// instead of hitting the browser's own "localhost" directly. On a phone
// accessing the dev server over LAN, "http://localhost:8080" resolves to
// the phone itself (nothing listening there) and every call fails with
// "Failed to fetch" — the relative path hits the Next dev server the
// phone is already talking to, which then proxies to 8080 server-side
// (same machine, so "localhost" is correct there). Desktop is unaffected
// since the page's own origin already is localhost in that case.
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "";

export async function accessToken(): Promise<string> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token;

  if (!token) {
    throw new Error("Your session has expired. Please log in again.");
  }
  return token;
}

export async function authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await accessToken();

  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...init.headers,
    },
  });

  if (res.status === 403) await signOutIfDeactivated(res.clone());
  return res;
}

// The account was deactivated while this session was open: end it and say why.
async function signOutIfDeactivated(res: Response): Promise<void> {
  const body = (await res.json().catch(() => null)) as { code?: string } | null;
  if (body?.code !== "account_deactivated") return;
  // Local only: the server already refuses this session.
  await supabase.auth.signOut({ scope: "local" });
  clearCurrentUser();
  window.location.assign("/auth?deactivated=1");
}
