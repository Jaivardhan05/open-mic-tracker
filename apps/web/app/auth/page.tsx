"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { useAuth } from "../../src/context/AuthContext";
import { requestedReturnPath } from "../../src/lib/returnTo";
import { takeEndReason } from "../../src/lib/session";
import CtaButton from "../../src/components/CtaButton";
import GoogleButton from "../../src/components/GoogleButton";
import {
  DEACTIVATED_MESSAGE,
  signInUser,
  takeGoogleError,
  type AuthUser,
} from "../../src/lib/auth";
import styles from "./auth.module.css";

type Mode = "login" | "signup";

function getRedirectPath(role: AuthUser["role"]): string {
  switch (role) {
    case "comedian":
      return "/home";
    case "venue_producer":
      return "/home";
    case "admin":
      return "/home";
    default:
      return "/auth";
  }
}

const END_MESSAGES = {
  expired: "Your session ended. Please log in again.",
  deactivated: DEACTIVATED_MESSAGE,
  no_profile: "Profile not found. Please log in again or contact support.",
};

export default function AuthPage() {
  const { user, isLoading: isAuthLoading, login } = useAuth();
  const router = useRouter();

  const [mode, setMode] = useState<Mode>("login");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("mode") === "signup") setMode("signup");
  }, []);

  // Says why, when a session was ended for the user.
  useEffect(() => {
    if (isAuthLoading || user) return;
    const reason = takeEndReason();
    const googleError = takeGoogleError();
    if (reason) setError(END_MESSAGES[reason]);
    else if (googleError) setError(googleError);
  }, [isAuthLoading, user]);

  useEffect(() => {
    // SetupGate takes a new account to its first-time step instead.
    if (isAuthLoading || !user || user.needsSetup) {
      return;
    }

    // The only redirect after login or signup: back to the page that asked for it.
    router.replace(requestedReturnPath() ?? getRedirectPath(user.role));
  }, [user, isAuthLoading, router]);

  async function handleLogin() {
    if (!loginEmail.trim() || !loginPassword.trim()) {
      setError("Please enter email and password");
      return;
    }

    setIsLoading(true);
    setError("");

    try {
      const { user: authUser, error: authError } = await signInUser(loginEmail.trim(), loginPassword);

      if (authError || !authUser) {
        setError(authError ?? "Invalid email or password");
        return;
      }

      login(authUser);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }

  // Neither the form nor a half-loaded page while the session is being checked.
  if (isAuthLoading || user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950">
        <div className="text-sm text-zinc-500">Loading...</div>
      </div>
    );
  }

  return (
    <div className={styles.authShell}>
      <div className={styles.authBackground} />
      <div className={styles.authLayer}>
      <main className={styles.authPage}>
      <section className={`glass-panel ${styles.cardShell}`}>
        <div className={styles.brandBlock}>
          <h1 className={styles.brandTitle}>
            <span className={styles.brandOpenMic}>GetYour</span>
            <span className={styles.brandTilde} aria-hidden="true">
              ~
            </span>
            <span className={styles.brandDelhi}>MIC</span>
          </h1>
          <p className={styles.brandSubtitle}>Take a stand, and find your spot.</p>
        </div>

        <div className="text-center">
          <Link href="/venues" className="inline-block min-h-[44px] py-3 text-sm text-zinc-400 underline underline-offset-4 hover:text-white">
            Browse venues without an account
          </Link>
        </div>

        <div className={styles.modeTabs}>
          <CtaButton
            type="button"
            active={mode === "login"}
            onClick={() => {
              setMode("login");
              setError("");
              setShowLoginPassword(false);
            }}
          >
            Log In
          </CtaButton>
          <CtaButton
            type="button"
            active={mode === "signup"}
            onClick={() => {
              setMode("signup");
              setError("");
            }}
          >
            Sign Up
          </CtaButton>
        </div>

        {mode === "login" ? (
          <div className={styles.formStack}>
            <form
              className={styles.formStack}
              onSubmit={(e) => {
                e.preventDefault();
                void handleLogin();
              }}
            >
              <div className={styles.fieldGroup}>
                <div className={styles.floatField}>
                  <input
                    id="login-email"
                    type="email"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    className={styles.floatInput}
                    placeholder=" "
                  />
                  <label className={styles.floatLabel} htmlFor="login-email">
                    Email
                  </label>
                  <span className={styles.floatBar} aria-hidden="true" />
                </div>
              </div>

              <div className={styles.fieldGroup}>
                <div className={`${styles.floatField} ${styles.inputShell}`}>
                  <input
                    id="login-password"
                    type={showLoginPassword ? "text" : "password"}
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    className={`${styles.floatInput} ${styles.passwordField}`}
                    placeholder=" "
                  />
                  <label className={styles.floatLabel} htmlFor="login-password">
                    Password
                  </label>
                  <span className={styles.floatBar} aria-hidden="true" />
                  <button
                    type="button"
                    className={styles.passwordToggle}
                    onClick={() => setShowLoginPassword((current) => !current)}
                    aria-label={showLoginPassword ? "Hide password" : "Show password"}
                  >
                    {showLoginPassword ? (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 3l18 18" />
                        <path d="M10.58 10.58a2 2 0 1 0 2.83 2.83" />
                        <path d="M9.88 5.1A10.92 10.92 0 0 1 12 5c5.5 0 9.5 7 9.5 7a20.17 20.17 0 0 1-4.18 4.82" />
                        <path d="M6.61 6.61A20.15 20.15 0 0 0 2.5 12s4 7 9.5 7a11.2 11.2 0 0 0 5.7-1.57" />
                      </svg>
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M2.5 12s4-7 9.5-7 9.5 7 9.5 7-4 7-9.5 7S2.5 12 2.5 12Z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              <div className={styles.linkRow}>
                <p className="text-right text-xs text-zinc-500">
                  Forgot your password? Continue with Google using the same email address.
                </p>
              </div>

              {error ? <div className={styles.errorBox}>{error}</div> : null}

              <div className={styles.submitButtonRow}>
                <CtaButton type="submit" disabled={isLoading}>
                  {isLoading ? "Signing in..." : "Sign in"}
                </CtaButton>
              </div>
            </form>

            <div className={styles.divider}>
              <span className={styles.dividerLine} />
              <span className={styles.dividerText}>or continue with</span>
              <span className={styles.dividerLine} />
            </div>

            <GoogleButton onError={setError} />

            <p className={styles.footerNote}>
              Don&apos;t have an account yet?{" "}
              <button
                type="button"
                className={styles.footerAction}
                onClick={() => {
                  setMode("signup");
                  setError("");
                  setShowLoginPassword(false);
                }}
              >
                Register for free
              </button>
            </p>
          </div>
        ) : (
          <div className={styles.formStack}>
            <p className="text-center text-sm leading-relaxed text-zinc-300">
              Sign up with your Google account. You choose comedian or venue on the next page.
            </p>
            {error ? <div className={styles.errorBox}>{error}</div> : null}
            <GoogleButton onError={setError} />
          </div>
        )}
      </section>
    </main>
      </div>
    </div>
  );
}