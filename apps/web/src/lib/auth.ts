export interface AuthUser {
  id: string;
  name: string;
  email: string;
  phone: string;
  city?: string;
  role: "comedian" | "venue_producer" | "admin";
  venueName?: string;
  bio?: string;
  contactEmail?: string;
  youtubeUrl?: string;
  xUrl?: string;
  instagramUrl?: string;
  mapsUrl?: string;
  createdAt: string;
  /** A new Google account that has not finished the first-time step. */
  needsSetup?: boolean;
}

export interface StoredAuthUser extends AuthUser {
  password: string;
}

import { requestedReturnPath } from "./returnTo";
import { clearThisDevice } from "./session";
import { googleReturn, supabase } from "./supabaseClient";

export function getCurrentUser(): AuthUser | null {
  if (typeof window === "undefined") {
    return null;
  }

  const raw = localStorage.getItem("openmic_user");
  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw) as AuthUser;
  } catch {
    return null;
  }
}

export function setCurrentUser(user: AuthUser): void {
  localStorage.setItem("openmic_user", JSON.stringify(user));
}

export function clearCurrentUser(): void {
  localStorage.removeItem("openmic_user");
}

export function generateMockId(): string {
  return "mock_" + Math.random().toString(36).substring(2, 15);
}

export function isAuthenticated(): boolean {
  return getCurrentUser() !== null;
}

export function getStoredUsers(): StoredAuthUser[] {
  if (typeof window === "undefined") {
    return [];
  }

  const raw = localStorage.getItem("openmic_users");
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredAuthUser[]) : [];
  } catch {
    return [];
  }
}

export function setStoredUsers(users: StoredAuthUser[]): void {
  localStorage.setItem("openmic_users", JSON.stringify(users));
}

export const DEACTIVATED_MESSAGE = "This account has been deactivated. Contact support.";

/** Opens Google's sign-in page and comes back to this page. Returns a message only if it could not open. */
export async function signInWithGoogle(): Promise<string | null> {
  const next = requestedReturnPath();
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: `${window.location.origin}/auth${next ? `?next=${encodeURIComponent(next)}` : ""}`,
      queryParams: { prompt: "select_account" },
    },
  });
  return error ? "Google sign-in isn't available right now. Please try again." : null;
}

/** What went wrong, if this page was opened by a failed Google sign-in. Told once, and cleared from the address bar. */
export function takeGoogleError(): string | null {
  const url = new URL(window.location.href);
  const hash = new URLSearchParams(url.hash.slice(1));
  const read = (key: string) => url.searchParams.get(key) ?? hash.get(key);
  const error = read("error");
  const unfinished = googleReturn.pending;
  googleReturn.pending = false;
  if (!error && !unfinished) return null;
  const code = read("error_code");
  for (const key of ["error", "error_code", "error_description", "code", "state"]) url.searchParams.delete(key);
  url.hash = "";
  window.history.replaceState(window.history.state, "", url);
  if (code === "user_banned") return DEACTIVATED_MESSAGE;
  if (!error) return "Google sign-in didn't finish. Please try again.";
  if (error === "access_denied" && !code) return "Google sign-in was cancelled.";
  return "Google sign-in didn't work. Please try again.";
}

export async function signInUser(email: string, password: string): Promise<{
  user: AuthUser | null;
  error: string | null;
}> {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) {
    return { user: null, error: error.code === "user_banned" ? DEACTIVATED_MESSAGE : error.message };
  }

  if (!data.user) {
    return { user: null, error: "Login failed" };
  }

  const profile = await loadProfile(data.user.id);
  if (profile.status === "ok") return { user: profile.user, error: null };

  // The app stays logged out, so no session may be left behind.
  await clearThisDevice();
  return {
    user: null,
    // Normally sign-in itself is banned; "deactivated" covers a ban that didn't go through.
    error: profile.status === "deactivated" ? DEACTIVATED_MESSAGE : "Profile not found. Please try again.",
  };
}

export type ProfileResult =
  | { status: "ok"; user: AuthUser }
  | { status: "missing" | "deactivated" | "unavailable" };

/** The canonical profile from public.users. "unavailable" means it could not be read, not that it is gone. */
export async function loadProfile(userId: string): Promise<ProfileResult> {
  const { data: profile, error } = await supabase.from("users").select("*").eq("id", userId).maybeSingle();

  if (error) return { status: "unavailable" };
  if (!profile) return { status: "missing" };
  if (profile.is_active === false) return { status: "deactivated" };

  let venueName: string | undefined;

  if (profile.role === "venue_producer") {
    const { data: venueData, error: venueError } = await supabase
      .from("venues")
      .select("name")
      .eq("owner_id", userId)
      .maybeSingle();

    if (venueError) return { status: "unavailable" };
    venueName = venueData?.name;
  }

  return {
    status: "ok",
    user: {
      id: userId,
      name: profile.name,
      email: profile.email,
      phone: profile.phone ?? "",
      role: profile.role as AuthUser["role"],
      venueName,
      ...(profile.role !== "comedian" ? { city: profile.city ?? "Delhi" } : {}),
      bio: profile.bio ?? undefined,
      contactEmail: profile.contact_email ?? undefined,
      youtubeUrl: profile.youtube_url ?? undefined,
      xUrl: profile.x_url ?? undefined,
      instagramUrl: profile.instagram_url ?? undefined,
      mapsUrl: profile.maps_url ?? undefined,
      createdAt: profile.created_at,
      ...(profile.onboarded_at === null ? { needsSetup: true } : {}),
    },
  };
}
