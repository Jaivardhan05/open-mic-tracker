"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { clearCurrentUser, getCurrentUser, loadProfile, setCurrentUser, type AuthUser } from "../lib/auth";
import {
  SESSION_ENDED,
  clearThisDevice,
  endSession,
  hasStoredSession,
  isRefusal,
  refusalReason,
  sessionStorageKey,
} from "../lib/session";
import { googleReturn, supabase } from "../lib/supabaseClient";

export interface AuthContextType {
  user: AuthUser | null;
  isLoading: boolean;
  login: (user: AuthUser) => void;
  logout: () => Promise<void>;
  updateUser: (updates: Partial<AuthUser>) => void;
}

const AuthContext = createContext<AuthContextType | null>(null);

// Renewing an expired token offline is retried for a long time; the page does not wait for all of it.
const SESSION_WAIT_MS = 8000;
const REFRESH_EVERY_MS = 30_000;

// An unchanged profile keeps the same object, so open forms are not reset.
function sameUser(a: AuthUser | null, b: AuthUser | null): boolean {
  if (!a || !b) return a === b;
  const flat = (u: AuthUser) => JSON.stringify(Object.entries(u).filter(([, v]) => v !== undefined).sort());
  return flat(a) === flat(b);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const userRef = useRef<AuthUser | null>(null);
  userRef.current = user;

  useEffect(() => {
    let active = true;
    let refreshedAt = 0;

    const show = (next: AuthUser | null) => setUser((prev) => (sameUser(prev, next) ? prev : next));

    // Asks Supabase whether the session still stands and re-reads the profile.
    async function refresh(restore = false) {
      if (!hasStoredSession() || (!restore && !getCurrentUser())) return;
      refreshedAt = Date.now();

      const { data, error } = await supabase.auth.getUser();
      if (error) {
        if (isRefusal(error)) await endSession(refusalReason(error));
        return;
      }
      const result = await loadProfile(data.user.id);
      // A logout may have happened while this was in flight.
      if (!active || !hasStoredSession() || (!restore && !getCurrentUser())) return;

      if (result.status === "ok") {
        setCurrentUser(result.user);
        show(result.user);
      } else if (result.status !== "unavailable") {
        await endSession(result.status === "missing" ? "no_profile" : "deactivated");
      }
    }

    async function start() {
      // The session from Google is stored only once its code has been exchanged.
      if (googleReturn.pending) {
        await Promise.race([supabase.auth.getSession(), new Promise((resolve) => setTimeout(resolve, SESSION_WAIT_MS))]);
        if (hasStoredSession()) googleReturn.pending = false;
      }
      if (hasStoredSession()) {
        const session = await Promise.race([
          supabase.auth.getSession().then(({ data }) => data.session),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), SESSION_WAIT_MS)),
        ]);
        const cached = getCurrentUser();
        if (hasStoredSession() && cached && (!session || session.user.id === cached.id)) {
          show(cached);
          void refresh();
        } else if (hasStoredSession()) {
          // A session with no usable cached copy: the session wins.
          await refresh(true);
        }
      }
      if (!hasStoredSession() && getCurrentUser()) void endSession("expired");
      if (active) setIsLoading(false);
    }

    // Brings this tab in line with what is stored, after another tab or the library changed it.
    function sync() {
      if (!active) return;
      const cached = getCurrentUser();
      if (!hasStoredSession()) {
        if (cached) void endSession("expired");
        show(null);
        return;
      }
      // Another account took over: reload so nothing of the previous one stays on screen.
      if (cached && userRef.current && cached.id !== userRef.current.id) {
        window.location.reload();
        return;
      }
      show(cached);
    }

    const onStorage = (e: StorageEvent) => {
      const tokenRemoved = e.key === sessionStorageKey() && e.newValue === null;
      if (e.key === null || e.key === "openmic_user" || tokenRemoved) setTimeout(sync, 50);
    };
    const onEnded = () => setUser(null);
    const onReturn = () => {
      if (document.visibilityState === "visible" && Date.now() - refreshedAt > REFRESH_EVERY_MS) void refresh();
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener(SESSION_ENDED, onEnded);
    window.addEventListener("online", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    // Only sign-out is handled here: login() covers sign-in, after signup has finished.
    const { data: listener } = supabase.auth.onAuthStateChange((event) => {
      // Deferred: calling the client inside this callback can deadlock it.
      if (event === "SIGNED_OUT") setTimeout(sync, 0);
    });

    void start();

    return () => {
      active = false;
      listener.subscription.unsubscribe();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SESSION_ENDED, onEnded);
      window.removeEventListener("online", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, []);

  function login(nextUser: AuthUser) {
    setCurrentUser(nextUser);
    setUser(nextUser);
  }

  async function logout() {
    // The cache goes first, so no tab treats this as a session that expired.
    clearCurrentUser();
    setUser(null);
    await clearThisDevice();
  }

  function updateUser(updates: Partial<AuthUser>) {
    if (!user) {
      return;
    }

    const updated = { ...user, ...updates };
    setCurrentUser(updated);
    setUser(updated);
  }

  return (
    <AuthContext.Provider value={{ user, isLoading, login, logout, updateUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextType {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return ctx;
}
