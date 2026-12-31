// From Uiverse.io by preet_7613 - https://uiverse.io/preet_7613/new-cougar-63
// MIT License, Copyright (c) preet_7613 (Preet)
"use client";

import { useRouter } from "next/navigation";

import CtaButton from "@/components/CtaButton";
import { useAuth } from "@/context/AuthContext";

import styles from "./not-found.module.css";

export default function NotFound() {
  const { user } = useAuth();
  const router = useRouter();

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-zinc-950 px-4 py-10 text-center">
      <div className={styles.container}>
        <svg className={styles.face} viewBox="0 0 320 380" aria-hidden="true">
          <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="25">
            <g className={styles.eyes} transform="translate(0,112.5)">
              <g transform="translate(15,0)">
                <polyline className={styles.eyeLid} points="37,0 0,120 75,120" />
                <polyline className={styles.pupil} points="55,120 55,155" strokeDasharray="35 35" />
              </g>
              <g transform="translate(230,0)">
                <polyline className={styles.eyeLid} points="37,0 0,120 75,120" />
                <polyline className={styles.pupil} points="55,120 55,155" strokeDasharray="35 35" />
              </g>
            </g>
            <rect className={styles.nose} x="132.5" y="112.5" width="55" height="155" rx="4" ry="4" />
            <g transform="translate(65,334)" strokeDasharray="102 102">
              <path className={styles.mouthLeft} d="M 0 30 C 0 30 40 0 95 0" />
              <path className={styles.mouthRight} d="M 95 0 C 150 0 190 30 190 30" />
            </g>
          </g>
        </svg>
      </div>

      <div>
        <h1 className="font-[family-name:var(--font-bebas)] text-4xl uppercase tracking-[0.06em] text-white">404</h1>
        <p className="mt-1 text-sm text-zinc-400">This page doesn&apos;t exist.</p>
      </div>

      <CtaButton type="button" onClick={() => router.push(user ? "/home" : "/venues")}>
        {user ? "Back to Home" : "Browse venues"}
      </CtaButton>
    </main>
  );
}
