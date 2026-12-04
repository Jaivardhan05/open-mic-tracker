"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import Navbar from "@/components/Navbar";
import Sidebar from "@/components/Sidebar";
import ComedianPayments from "@/components/payments/ComedianPayments";
import OwnerPayments from "@/components/venue-dashboard/billing/OwnerPayments";
import { useAuth } from "@/context/AuthContext";

// One address, two sides: a comedian sees the bills they owe, a venue owner the bills they sent.
// Choosing the side here is only about what to draw. Who may read or decide anything is settled by
// the API (role from the database, own rows only) and by the database functions.
export default function PaymentsPage() {
  const { user, isLoading: isAuthLoading } = useAuth();
  const router = useRouter();
  const allowed = user?.role === "comedian" || user?.role === "venue_producer";

  useEffect(() => {
    if (isAuthLoading) return;
    if (!user) router.push("/auth");
    else if (!allowed) router.replace("/home");
  }, [user, allowed, isAuthLoading, router]);

  if (isAuthLoading || !user || !allowed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950">
        <div className="text-sm text-zinc-500">Loading...</div>
      </div>
    );
  }

  return (
    <div className="layout-root">
      <Navbar />
      <Sidebar onFilter={() => {}} />

      {/* Each side renders its pop-ups directly inside <main>, not as a child of .layout-root
          (globals.css forces position: relative there) and never inside a glass panel. */}
      <main
        className="main-content-glass sidebar-content-margin overflow-y-auto pb-12 text-gray-100 lg:ml-[var(--sidebar-w)]"
        style={{ height: "calc(100dvh - 3.5rem)", marginTop: "3.5rem" }}
      >
        {user.role === "comedian" ? <ComedianPayments key={user.id} /> : <OwnerPayments key={user.id} />}
      </main>
    </div>
  );
}
