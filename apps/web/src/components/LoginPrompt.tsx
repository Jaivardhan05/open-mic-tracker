"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";

import CtaButton from "@/components/CtaButton";
import ModalShell from "@/components/ModalShell";
import { useAuth } from "@/context/AuthContext";
import { loginPath } from "@/lib/returnTo";

/** Asks a visitor to sign up or log in. `next`: where to go afterwards, otherwise the current page. */
type Ask = (next?: string) => void;

const LoginPromptContext = createContext<Ask | null>(null);

// Rendered at the root, so the dialog is never inside a page's layout or glass panel.
export function LoginPromptProvider({ children }: { children: ReactNode }) {
  const [next, setNext] = useState<string | null>(null);
  const { user } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const ask = useCallback<Ask>((to) => setNext(loginPath(to)), []);

  function go(mode?: "signup") {
    if (!next) return;
    const url = mode ? `${next}${next.includes("?") ? "&" : "?"}mode=${mode}` : next;
    setNext(null);
    router.push(url);
  }

  return (
    <LoginPromptContext.Provider value={ask}>
      {children}
      {next && !user && pathname !== "/auth" ? (
        <ModalShell title="Join GetYourMIC" maxWidthClass="max-w-sm" onClose={() => setNext(null)}>
          <p className="mt-3 text-sm leading-relaxed text-zinc-300">
            Sign up or log in to unlock all other features and pages.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-6">
            <CtaButton type="button" onClick={() => go("signup")}>
              Sign up
            </CtaButton>
            <CtaButton type="button" onClick={() => go()}>
              Log in
            </CtaButton>
            <button type="button" onClick={() => setNext(null)} className="min-h-[44px] text-sm text-zinc-500 hover:text-white">
              Not now
            </button>
          </div>
        </ModalShell>
      ) : null}
    </LoginPromptContext.Provider>
  );
}

export function useLoginPrompt(): Ask {
  const ask = useContext(LoginPromptContext);
  if (!ask) throw new Error("useLoginPrompt must be used within LoginPromptProvider");
  return ask;
}
