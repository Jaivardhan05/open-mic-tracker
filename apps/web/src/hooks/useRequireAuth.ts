"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import { useLoginPrompt } from "@/components/LoginPrompt";
import { useAuth } from "@/context/AuthContext";
import { loginPath } from "@/lib/returnTo";
import { hasEndReason } from "@/lib/session";

/**
 * For pages that need a login. A visitor is shown the venues with the sign-up
 * prompt. A session cut off goes to the login page and comes back afterwards.
 * After a Log Out, nothing is remembered.
 */
export function useRequireAuth() {
  const auth = useAuth();
  const router = useRouter();
  const askToLogIn = useLoginPrompt();
  const wasLoggedIn = useRef(false);
  const { user, isLoading } = auth;

  useEffect(() => {
    if (isLoading) return;
    if (user) {
      wasLoggedIn.current = true;
    } else if (hasEndReason()) {
      router.replace(loginPath());
    } else if (wasLoggedIn.current) {
      router.replace("/auth");
    } else {
      askToLogIn(window.location.pathname + window.location.search + window.location.hash);
      router.replace("/venues");
    }
  }, [user, isLoading, router, askToLogIn]);

  return auth;
}
