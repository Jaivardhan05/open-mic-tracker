import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn("Missing Supabase environment variables");
}

/** Pending: this page was opened by Google's sign-in, and its code has not become a session (yet). */
export const googleReturn = {
  pending: typeof window !== "undefined" && new URLSearchParams(window.location.search).has("code"),
};

// pkce: the address bar carries a one-time code after Google, never the session itself.
export const supabase = createClient(supabaseUrl, supabaseAnonKey, { auth: { flowType: "pkce" } });
