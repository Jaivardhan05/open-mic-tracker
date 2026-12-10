import type { AdminAccount, AdminAccountSearch } from "@repo/types";

import { authorizedFetch } from "@/lib/apiClient";

// Admin account actions. The server decides what is allowed; these only turn its answers into
// something the Accounts panel can show.

const UNSURE = "Couldn't reach the server. Look the account up again before you retry.";

const MESSAGES: Record<string, string> = {
  not_found: "That account could not be found.",
  bad_value: "Type at least 2 characters.",
  invalid_reason: "Write a reason of 10 to 500 characters.",
  confirmation_required: "Type the word exactly to confirm.",
  blocked: "Something now blocks this. Look the account up again to see what.",
  is_admin: "Admin accounts can't be deactivated.",
  not_deactivated: "This account is already active.",
  already_unlinked: "This account is already unlinked.",
  not_unlinked: "This account is already linked.",
  unban_failed: "The account is active again, but sign-in is still blocked. Try Reactivate once more.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

type Reply<T> = { success: true; data: T } | { success: false; error: string };

async function send<T>(method: "POST" | "DELETE", path: string, body: Record<string, unknown>): Promise<Reply<T>> {
  try {
    const res = await authorizedFetch(`/api/admin${path}`, { method, body: JSON.stringify(body) });
    const json = (await res.json().catch(() => null)) as (T & { code?: string }) | null;
    if (res.ok && json) return { success: true, data: json };
    return { success: false, error: MESSAGES[json?.code ?? ""] ?? (res.status >= 500 ? UNSURE : "Something went wrong. Please try again.") };
  } catch (err) {
    const expired = err instanceof Error && /session has expired/i.test(err.message);
    return { success: false, error: expired ? (err as Error).message : UNSURE };
  }
}

export const searchAccounts = (q: string) => send<AdminAccountSearch>("POST", "/accounts/search", { q });

export const lookupAccount = (email: string) => send<AdminAccount>("POST", "/accounts/lookup", { email });

export const deactivateAccount = (id: string, reason: string, confirm: string) =>
  send<{ sign_in_banned: boolean }>("POST", `/accounts/${encodeURIComponent(id)}/deactivate`, { reason, confirm });

export const reactivateAccount = (id: string, reason: string) =>
  send<{ sign_in_banned: boolean }>("POST", `/accounts/${encodeURIComponent(id)}/reactivate`, { reason });

export const unlinkEmail = (id: string, reason: string) =>
  send<{ email_unlinked: boolean }>("POST", "/dues-overrides", { user_id: id, reason });

export const relinkEmail = (id: string, reason: string) =>
  send<{ email_unlinked: boolean }>("DELETE", `/dues-overrides/${encodeURIComponent(id)}`, { reason });
