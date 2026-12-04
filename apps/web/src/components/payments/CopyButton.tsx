"use client";

import { useState } from "react";

import CtaButton from "@/components/CtaButton";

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
    <CtaButton
      type="button"
      onClick={handleCopy}
      aria-label={`${label} ${text}`}
      variant={state === "copied" ? "free" : state === "failed" ? "danger" : "default"}
      className="min-h-[44px]"
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : label}
    </CtaButton>
  );
}
