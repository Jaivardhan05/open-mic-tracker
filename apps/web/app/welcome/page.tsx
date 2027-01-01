"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";

import CtaButton from "@/components/CtaButton";
import { useAuth } from "@/context/AuthContext";
import { authorizedFetch } from "@/lib/apiClient";
import { loadProfile } from "@/lib/auth";
import { requestedReturnPath } from "@/lib/returnTo";

import styles from "../auth/auth.module.css";

type Role = "comedian" | "venue_producer";

const ROLE_ORDER: Role[] = ["comedian", "venue_producer"];
const FAILED = "Something went wrong. Please try again.";

// Marquee rim: 56 evenly spaced round "bulbs" (pathLength 100 / 56) so the dotted
// outline closes with no uneven seam at any card size.
const BULB_DASH = "0 1.7857";

// The first-time step of a new Google account: account type, name, phone and, for a venue, its name.
// The account type cannot be changed afterwards, so the page says so.
export default function WelcomePage() {
  const { user, isLoading, login, logout } = useAuth();
  const router = useRouter();
  const [role, setRole] = useState<Role>("comedian");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [venueName, setVenueName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const googleName = user?.name ?? "";
  useEffect(() => setName(googleName), [googleName]);

  useEffect(() => {
    if (isLoading) return;
    if (!user) router.replace("/auth");
    else if (!user.needsSetup) router.replace(requestedReturnPath() ?? "/home");
  }, [user, isLoading, router]);

  async function finish() {
    if (!user) return;
    if (name.trim().length < 2) return setError("Please enter your full name");
    if (phone.replace(/\D/g, "").length < 10)
      return setError("Phone number must be at least 10 digits");
    if (role === "venue_producer" && venueName.trim().length < 2)
      return setError("Please enter your venue's name");

    setBusy(true);
    setError("");
    try {
      const res = await authorizedFetch("/api/me/onboarding", {
        method: "POST",
        body: JSON.stringify({
          role,
          name,
          phone,
          venue_name: role === "venue_producer" ? venueName : undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
      };
      // Already done: finished in another tab, or an earlier answer was lost on the way.
      if (!res.ok && body.code !== "already_done") {
        setError(body.error ?? FAILED);
        return;
      }
      const profile = await loadProfile(user.id);
      if (profile.status === "ok") login(profile.user);
      else
        setError(
          "Your account is set up, but the page couldn't load. Please refresh.",
        );
    } catch {
      setError(FAILED);
    } finally {
      setBusy(false);
    }
  }

  const roleCardClassName = (active: boolean) =>
    `${styles.roleCard} ${active ? styles.roleCardActive : ""}`;

  // Standard radio-group keyboard pattern: arrows move + select (wrapping), via setRole only.
  function handleRoleKeyDown(
    e: KeyboardEvent<HTMLButtonElement>,
    current: Role,
  ) {
    let step = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") step = 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") step = -1;
    if (step === 0) return;

    e.preventDefault();
    const nextIndex =
      (ROLE_ORDER.indexOf(current) + step + ROLE_ORDER.length) %
      ROLE_ORDER.length;
    const nextRole = ROLE_ORDER[nextIndex];
    if (!nextRole) return;
    setRole(nextRole);
    // Roving tabindex: move focus with the selection so the keyboard user isn't left on a -1 panel.
    (
      e.currentTarget.parentElement?.children[nextIndex] as
        | HTMLElement
        | undefined
    )?.focus();
  }

  const marquee = (
    <span className={styles.roleMarquee} aria-hidden="true">
      <svg>
        <rect
          className={styles.roleBulbsOff}
          rx="13"
          pathLength="100"
          strokeDasharray={BULB_DASH}
        />
        <rect
          className={styles.roleBulbsOn}
          rx="13"
          pathLength="100"
          strokeDasharray={BULB_DASH}
        />
      </svg>
    </span>
  );

  const check = (
    <span className={styles.roleCheck} aria-hidden="true">
      <svg
        width="10"
        height="10"
        viewBox="0 0 10 10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <polyline points="2 5.2 4.2 7.4 8 2.8" />
      </svg>
    </span>
  );

  if (isLoading || !user?.needsSetup) {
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
              <h1 className={styles.brandTitle}>Welcome</h1>
              <p className={styles.brandSubtitle}>
                One last step: tell us who you are.
              </p>
            </div>

            <div
              className={styles.roleGrid}
              role="radiogroup"
              aria-label="Account type"
            >
              <button
                type="button"
                role="radio"
                aria-checked={role === "comedian"}
                tabIndex={role === "comedian" ? 0 : -1}
                disabled={busy}
                onClick={() => setRole("comedian")}
                onKeyDown={(e) => handleRoleKeyDown(e, "comedian")}
                className={roleCardClassName(role === "comedian")}
              >
                {marquee}
                {check}
                <span
                  className={`${styles.roleIcon} ${role === "comedian" ? styles.roleIconActive : ""}`}
                >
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
                disabled={busy}
                onClick={() => setRole("venue_producer")}
                onKeyDown={(e) => handleRoleKeyDown(e, "venue_producer")}
                className={roleCardClassName(role === "venue_producer")}
              >
                {marquee}
                {check}
                <span
                  className={`${styles.roleIcon} ${role === "venue_producer" ? styles.roleIconActive : ""}`}
                >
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

            <form
              className={styles.formStack}
              onSubmit={(e) => {
                e.preventDefault();
                void finish();
              }}
            >
              <p className="text-center text-xs text-zinc-500">
                You can&apos;t change the account type later.
              </p>
              {role === "venue_producer" ? (
                <div className={styles.fieldGroup}>
                  <div className={styles.floatField}>
                    <input
                      id="welcome-venue"
                      value={venueName}
                      onChange={(e) => setVenueName(e.target.value)}
                      className={styles.floatInput}
                      placeholder=" "
                      disabled={busy}
                      maxLength={100}
                    />
                    <label
                      className={styles.floatLabel}
                      htmlFor="welcome-venue"
                    >
                      Venue name
                    </label>
                    <span className={styles.floatBar} aria-hidden="true" />
                  </div>
                </div>
              ) : null}
              <div className={styles.fieldGroup}>
                <div className={styles.floatField}>
                  <input
                    id="welcome-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className={styles.floatInput}
                    placeholder=" "
                    disabled={busy}
                    maxLength={100}
                    autoComplete="name"
                  />
                  <label className={styles.floatLabel} htmlFor="welcome-name">
                    Your full name
                  </label>
                  <span className={styles.floatBar} aria-hidden="true" />
                </div>
              </div>
              <div className={styles.fieldGroup}>
                <div className={styles.floatField}>
                  <input
                    id="welcome-phone"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className={styles.floatInput}
                    placeholder=" "
                    disabled={busy}
                    type="tel"
                    autoComplete="tel"
                  />
                  <label className={styles.floatLabel} htmlFor="welcome-phone">
                    Phone number
                  </label>
                  <span className={styles.floatBar} aria-hidden="true" />
                </div>
              </div>

              {error ? <div className={styles.errorBox}>{error}</div> : null}

              <div className={styles.submitButtonRow}>
                <CtaButton type="submit" disabled={busy}>
                  {busy ? "Setting up..." : "Finish"}
                </CtaButton>
              </div>
              {role === "venue_producer" ? (
                <p className={styles.supportText}>
                  Your venue will be reviewed by our team before going live.
                </p>
              ) : null}
              <p className={styles.footerNote}>
                Signed in as {user.email}.{" "}
                <button
                  type="button"
                  className={styles.footerAction}
                  disabled={busy}
                  onClick={() => void logout()}
                >
                  Use another account
                </button>
              </p>
            </form>
          </section>
        </main>
      </div>
    </div>
  );
}
