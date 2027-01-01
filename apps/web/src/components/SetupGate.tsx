"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";

import { useAuth } from "@/context/AuthContext";
import { requestedReturnPath, welcomePath } from "@/lib/returnTo";

// Pages a new account may read before it is set up.
const OPEN = ["/welcome", "/support"];

/** Sends a new Google account to the first-time step from wherever it lands. The API refuses it until then. */
export default function SetupGate() {
  const { user } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const waiting = user?.needsSetup === true && !OPEN.includes(pathname);

  useEffect(() => {
    if (waiting) router.replace(welcomePath(requestedReturnPath() ?? undefined));
  }, [waiting, router]);

  return null;
}
