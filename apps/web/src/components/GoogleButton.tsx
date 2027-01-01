"use client";

import { useEffect, useState } from "react";

import { signInWithGoogle } from "@/lib/auth";

import styles from "../../app/auth/auth.module.css";

/** Leaves for Google's sign-in page. The same button signs in and signs up. */
export default function GoogleButton({ onError }: { onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);

  // Coming back with the Back button restores the page as it was left: make the button usable again.
  useEffect(() => {
    const restore = () => setBusy(false);
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  async function go() {
    setBusy(true);
    onError("");
    const error = await signInWithGoogle();
    if (error) {
      onError(error);
      setBusy(false);
    }
  }

  return (
    <div className={styles.googleButtonWrap}>
      <button type="button" className={styles.googleButton} disabled={busy} onClick={() => void go()}>
        <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
          <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303C33.655 32.659 29.382 36 24 36c-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.938 3.047l5.657-5.657C34.142 6.053 29.327 4 24 4 12.954 4 4 12.954 4 24s8.954 20 20 20 20-8.954 20-20c0-1.341-.138-2.65-.389-3.917z" />
          <path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.938 3.047l5.657-5.657C34.142 6.053 29.327 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
          <path fill="#4CAF50" d="M24 44c5.204 0 9.915-1.99 13.454-5.221l-6.196-5.238C29.26 35.091 26.813 36 24 36c-5.361 0-9.621-3.317-11.292-8.027l-6.52 5.024C9.496 40.556 16.113 44 24 44z" />
          <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303c-1.561 4.659-5.792 8-11.303 8-3.355 0-6.435-1.13-8.708-3.026l-6.522 5.022C11.011 40.135 17.041 44 24 44c10.996 0 20-8.954 20-20 0-1.341-.138-2.65-.389-3.917z" />
        </svg>
        <span>{busy ? "Opening Google…" : "Continue with Google"}</span>
      </button>
    </div>
  );
}
