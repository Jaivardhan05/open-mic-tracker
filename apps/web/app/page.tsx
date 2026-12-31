"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { useAuth } from "../src/context/AuthContext";
import { hasEndReason } from "../src/lib/session";

export default function RootPage() {
  const { user, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (isLoading) {
      return;
    }

    if (!user) {
      // A visitor browses; a session that just ended goes to the login page to say why.
      router.push(hasEndReason() ? "/auth" : "/venues");
      return;
    }

    switch (user.role) {
      case "comedian":
        router.push("/home");
        break;
      case "venue_producer":
        router.push("/home");
        break;
      case "admin":
        router.push("/home");
        break;
      default:
        router.push("/auth");
    }
  }, [user, isLoading, router]);

  return null;
}
