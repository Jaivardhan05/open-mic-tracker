"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { useAuth } from "../../src/context/AuthContext";
import { requestedReturnPath } from "../../src/lib/returnTo";
import { takeEndReason } from "../../src/lib/session";
import CtaButton from "../../src/components/CtaButton";
import {
  DEACTIVATED_MESSAGE,
  signInUser,
  signUpComedian,
  signUpVenueProducer,
  type AuthUser,
} from "../../src/lib/auth";
import styles from "./auth.module.css";

type Mode = "login" | "signup";
type SignupRole = "comedian" | "venue_producer";

const ROLE_ORDER: SignupRole[] = ["comedian", "venue_producer"];

// Marquee rim: 56 evenly spaced round "bulbs" (pathLength 100 / 56) so the dotted
// outline closes with no uneven seam at any card size.
const BULB_DASH = "0 1.7857";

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
  const [role, setRole] = useState<SignupRole>("comedian");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState("");
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  const [comedianName, setComedianName] = useState("");
  const [comedianEmail, setComedianEmail] = useState("");
  const [comedianPhone, setComedianPhone] = useState("");
  const [comedianPassword, setComedianPassword] = useState("");

  const [venueName, setVenueName] = useState("");
  const [venueProducerName, setVenueProducerName] = useState("");
  const [venueProducerEmail, setVenueProducerEmail] = useState("");
  const [venueProducerPhone, setVenueProducerPhone] = useState("");
  const [venueProducerPassword, setVenueProducerPassword] = useState("");

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("mode") === "signup") setMode("signup");
  }, []);

  // Says why, when a session was ended for the user.
  useEffect(() => {
    if (isAuthLoading || user) return;
    const reason = takeEndReason();
    if (reason) setError(END_MESSAGES[reason]);
  }, [isAuthLoading, user]);

  useEffect(() => {
    if (isAuthLoading || !user) {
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

  async function handleSignup() {
    setIsLoading(true);
    setError("");
    try {
      const activeEmail = role === "comedian" ? comedianEmail.trim() : venueProducerEmail.trim();
      const activePhone = role === "comedian" ? comedianPhone.trim() : venueProducerPhone.trim();
      const activePassword = role === "comedian" ? comedianPassword : venueProducerPassword;

      if (role === "comedian") {
        if (
          !comedianName.trim() ||
          !comedianEmail.trim() ||
          !comedianPhone.trim() ||
          !comedianPassword
        ) {
          setError("Please fill all required comedian fields");
          return;
        }
      }

      if (role === "venue_producer") {
        if (
          !venueName.trim() ||
          !venueProducerName.trim() ||
          !venueProducerEmail.trim() ||
          !venueProducerPhone.trim() ||
          !venueProducerPassword
        ) {
          setError("Please fill all required venue producer fields");
          return;
        }
      }

      if (!activeEmail.includes("@")) {
        setError("Please enter a valid email address");
        return;
      }

      if (activePhone.replace(/\D/g, "").length < 10) {
        setError("Phone number must be at least 10 digits");
        return;
      }

      if (activePassword.length < 6) {
        setError("Password must be at least 6 characters");
        return;
      }

      if (role === "comedian") {
        const { user: authUser, error: authError } = await signUpComedian({
          name: comedianName.trim(),
          email: comedianEmail.trim(),
          phone: comedianPhone.trim(),
          password: comedianPassword,
        });

        if (authError || !authUser) {
          setError(authError ?? "Signup failed");
          return;
        }

        login(authUser);
        return;
      }

    const { user: authUser, error: authError } = await signUpVenueProducer({
      venueName: venueName.trim(),
      name: venueProducerName.trim(),
      email: venueProducerEmail.trim(),
      phone: venueProducerPhone.trim(),
      password: venueProducerPassword,
    });

    if (authError || !authUser) {
      setError(authError ?? "Signup failed");
      return;
    }

      login(authUser);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setIsLoading(false);
    }
  }

  const roleCardClassName = (active: boolean) => `${styles.roleCard} ${active ? styles.roleCardActive : ""}`;

  // Standard radio-group keyboard pattern: arrows move + select (wrapping), via setRole only.
  function handleRoleKeyDown(e: KeyboardEvent<HTMLButtonElement>, current: SignupRole) {
    let step = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") step = 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") step = -1;
    if (step === 0) return;

    e.preventDefault();
    const nextIndex = (ROLE_ORDER.indexOf(current) + step + ROLE_ORDER.length) % ROLE_ORDER.length;
    const nextRole = ROLE_ORDER[nextIndex];
    if (!nextRole) return;
    setRole(nextRole);
    // Roving tabindex: move focus with the selection so the keyboard user isn't left on a -1 panel.
    (e.currentTarget.parentElement?.children[nextIndex] as HTMLElement | undefined)?.focus();
  }

  const marquee = (
    <span className={styles.roleMarquee} aria-hidden="true">
      <svg>
        <rect className={styles.roleBulbsOff} rx="13" pathLength="100" strokeDasharray={BULB_DASH} />
        <rect className={styles.roleBulbsOn} rx="13" pathLength="100" strokeDasharray={BULB_DASH} />
      </svg>
    </span>
  );

  const check = (
    <span className={styles.roleCheck} aria-hidden="true">
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <polyline points="2 5.2 4.2 7.4 8 2.8" />
      </svg>
    </span>
  );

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

        {mode === "signup" ? (
          <div className={styles.roleGrid} role="radiogroup" aria-label="Account type">
            <button
              type="button"
              role="radio"
              aria-checked={role === "comedian"}
              tabIndex={role === "comedian" ? 0 : -1}
              onClick={() => setRole("comedian")}
              onKeyDown={(e) => handleRoleKeyDown(e, "comedian")}
              className={roleCardClassName(role === "comedian")}
            >
              {marquee}
              {check}
              <span className={`${styles.roleIcon} ${role === "comedian" ? styles.roleIconActive : ""}`}>
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 2a3 3 0 0 1 3 3v7a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                  <line x1="8" y1="22" x2="16" y2="22" />
                </svg>
              </span>
              <p className={styles.roleTitle}>Comedian</p>
              <p className={styles.roleText}>Find and book open mic spots</p>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={role === "venue_producer"}
              tabIndex={role === "venue_producer" ? 0 : -1}
              onClick={() => setRole("venue_producer")}
              onKeyDown={(e) => handleRoleKeyDown(e, "venue_producer")}
              className={roleCardClassName(role === "venue_producer")}
            >
              {marquee}
              {check}
              <span className={`${styles.roleIcon} ${role === "venue_producer" ? styles.roleIconActive : ""}`}>
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  <polyline points="9 22 9 12 15 12 15 22" />
                </svg>
              </span>
              <p className={styles.roleTitle}>Venue Producer</p>
              <p className={styles.roleText}>List and manage your venue</p>
            </button>
          </div>
        ) : null}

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
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={(event) => {
                    event.preventDefault();
                  }}
                >
                  Forgot Password?
                </button>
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

            <div className={styles.googleButtonWrap}>
              <button type="button" className={styles.googleButton}>
                <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
                  <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303C33.655 32.659 29.382 36 24 36c-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.938 3.047l5.657-5.657C34.142 6.053 29.327 4 24 4 12.954 4 4 12.954 4 24s8.954 20 20 20 20-8.954 20-20c0-1.341-.138-2.65-.389-3.917z" />
                  <path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.938 3.047l5.657-5.657C34.142 6.053 29.327 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
                  <path fill="#4CAF50" d="M24 44c5.204 0 9.915-1.99 13.454-5.221l-6.196-5.238C29.26 35.091 26.813 36 24 36c-5.361 0-9.621-3.317-11.292-8.027l-6.52 5.024C9.496 40.556 16.113 44 24 44z" />
                  <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303c-1.561 4.659-5.792 8-11.303 8-3.355 0-6.435-1.13-8.708-3.026l-6.522 5.022C11.011 40.135 17.041 44 24 44c10.996 0 20-8.954 20-20 0-1.341-.138-2.65-.389-3.917z" />
                </svg>
                <span>Google</span>
              </button>
            </div>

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
        ) : role === "comedian" ? (
          <form
            className={styles.formStack}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSignup();
            }}
          >
            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="comedian-name"
                  value={comedianName}
                  onChange={(e) => setComedianName(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="comedian-name">
                  Full name
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="comedian-email"
                  type="email"
                  value={comedianEmail}
                  onChange={(e) => setComedianEmail(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="comedian-email">
                  Email
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="comedian-phone"
                  value={comedianPhone}
                  onChange={(e) => setComedianPhone(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="comedian-phone">
                  Phone number
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="comedian-password"
                  type="password"
                  value={comedianPassword}
                  onChange={(e) => setComedianPassword(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="comedian-password">
                  Password
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            {error ? <div className={styles.errorBox}>{error}</div> : null}

            <div className={styles.submitButtonRow}>
              <CtaButton type="submit" disabled={isLoading}>
                {isLoading ? "Creating account..." : "Sign Up"}
              </CtaButton>
            </div>
          </form>
        ) : (
          <form
            className={styles.formStack}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSignup();
            }}
          >
            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="venue-name"
                  value={venueName}
                  onChange={(e) => setVenueName(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="venue-name">
                  Venue name
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="venue-producer-name"
                  value={venueProducerName}
                  onChange={(e) => setVenueProducerName(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="venue-producer-name">
                  Your full name
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="venue-producer-email"
                  type="email"
                  value={venueProducerEmail}
                  onChange={(e) => setVenueProducerEmail(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="venue-producer-email">
                  Email
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="venue-producer-phone"
                  value={venueProducerPhone}
                  onChange={(e) => setVenueProducerPhone(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="venue-producer-phone">
                  Phone number
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <div className={styles.floatField}>
                <input
                  id="venue-producer-password"
                  type="password"
                  value={venueProducerPassword}
                  onChange={(e) => setVenueProducerPassword(e.target.value)}
                  className={styles.floatInput}
                  placeholder=" "
                />
                <label className={styles.floatLabel} htmlFor="venue-producer-password">
                  Password
                </label>
                <span className={styles.floatBar} aria-hidden="true" />
              </div>
            </div>

            {error ? <div className={styles.errorBox}>{error}</div> : null}

            <div className={styles.submitButtonRow}>
              <CtaButton type="submit" disabled={isLoading}>
                {isLoading ? "Creating account..." : "Sign Up"}
              </CtaButton>
            </div>

            <p className={styles.supportText}>Your venue will be reviewed by our team before going live.</p>
          </form>
        )}
      </section>
    </main>
      </div>
    </div>
  );
}