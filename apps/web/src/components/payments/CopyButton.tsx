"use client";

import { useState } from "react";

// Copies a short piece of text (the payee UPI ID). Falls back to selecting nothing and says so,
// rather than failing silently, when the clipboard is not available.
export default function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1800);
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={`${label} ${text}`}
      className="min-h-[44px] rounded-lg border border-white/15 px-3 text-xs font-semibold text-[#38bdf8] transition-colors hover:border-[#38bdf8]/60"
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : label}
    </button>
  );
}
