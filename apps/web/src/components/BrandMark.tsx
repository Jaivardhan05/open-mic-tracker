"use client";

import Link from "next/link";

import { useAuth } from "@/context/AuthContext";

interface BrandMarkProps {
  variant?: "nav" | "hero";
  className?: string;
}

export default function BrandMark({ variant = "nav", className = "" }: BrandMarkProps) {
  const { user } = useAuth();

  return (
    <Link
      href={user ? "/home" : "/venues"}
      aria-label="GetYourMIC, go to home"
      className={`brand-mark brand-mark-${variant} ${className} motion-safe:transition-transform motion-safe:duration-75 motion-safe:active:scale-[0.97] rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:ring-offset-2 focus-visible:ring-offset-black`}
    >
      <span className="brand-openmic">GetYour</span>
      <span className="brand-tilde">~</span>
      <span className="brand-delhi">MIC</span>
    </Link>
  );
}
