// The Supabase session is what "logged in" means. `openmic_user` is only a
// cached copy for the screens, and must never outlive the session.
import { isAuthApiError, isAuthSessionMissingError } from "@supabase/supabase-js";

import { clearCurrentUser, getCurrentUser } from "./auth";
import { supabase } from "./supabaseClient";

export type EndReason = "expired" | "deactivated" | "no_profile";

/** Fired in this tab when the session was ended for the user. */
export const SESSION_ENDED = "openmic:session-ended";

const NOTICE_KEY = "openmic_auth_notice";
const REVOKE_WAIT_MS = 4000;

/** The library's own storage key, read rather than set so it never changes. */
export function sessionStorageKey(): string {
  return (supabase.auth as unknown as { storageKey: string }).storageKey;
}

/** False once the library (or a logout) has removed the session. Being offline does not remove it. */
export function hasStoredSession(): boolean {
  return localStorage.getItem(sessionStorageKey()) !== null;
}

/** True only when Supabase answered and refused. Network and server errors are not refusals. */
export function isRefusal(error: unknown): boolean {
  if (isAuthSessionMissingError(error)) return true;
  return isAuthApiError(error) && [400, 401, 403, 404].includes(error.status);
}

export function refusalReason(error: unknown): EndReason {
  return isAuthApiError(error) && error.code === "user_banned" ? "deactivated" : "expired";
}

/** Signs out this device only, and clears it even when the server cannot be reached. */
export async function clearThisDevice(): Promise<void> {
  await Promise.race([
    supabase.auth.signOut({ scope: "local" }).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, REVOKE_WAIT_MS)),
  ]);
  const key = sessionStorageKey();
  for (const k of [key, `${key}-user`, `${key}-code-verifier`]) localStorage.removeItem(k);
}

/** Ends a session the user did not end themselves, and remembers why for the login page. */
export async function endSession(reason: EndReason): Promise<void> {
  // "deactivated" may replace an "expired" noted a moment earlier by the library's own sign-out.
  if (getCurrentUser() || reason === "deactivated") sessionStorage.setItem(NOTICE_KEY, reason);
  clearCurrentUser();
  window.dispatchEvent(new Event(SESSION_ENDED));
  await clearThisDevice();
}

export function hasEndReason(): boolean {
  return sessionStorage.getItem(NOTICE_KEY) !== null;
}

export function takeEndReason(): EndReason | null {
  const reason = sessionStorage.getItem(NOTICE_KEY) as EndReason | null;
  sessionStorage.removeItem(NOTICE_KEY);
  return reason;
}

/**
 * The API answered 401. "retry": a fresh token was issued. "ended": Supabase
 * refused too, and this device is now logged out. "keep": Supabase could not be asked.
 */
export async function recoverFromUnauthorized(): Promise<"retry" | "ended" | "keep"> {
  const { data, error } = await supabase.auth.refreshSession();
  if (data.session) return "retry";
  if (!isRefusal(error)) return "keep";
  await endSession(refusalReason(error));
  return "ended";
}
