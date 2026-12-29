"use client";

import { useEffect, useState } from "react";

import { authorizedFetch } from "@/lib/apiClient";

// The venue's QR for one bill. The link the server gives lasts a minute, so the picture is read
// once and kept in the page: "Save QR image" then works however long the bill stays open.
export default function PaymentQr({ billId }: { billId: string }) {
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let objectUrl = "";
    let gone = false;
    (async () => {
      try {
        const res = await authorizedFetch(`/api/me/bills/${billId}/qr`);
        if (!res.ok) throw new Error("qr");
        const { url } = (await res.json()) as { url: string };
        const image = await fetch(url);
        if (!image.ok) throw new Error("qr image");
        const blob = await image.blob();
        if (gone) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      } catch {
        if (!gone) setFailed(true);
      }
    })();
    return () => {
      gone = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [billId]);

  if (failed) return <p className="mt-2 text-xs text-zinc-500">The QR couldn&apos;t be loaded. Use the UPI ID above.</p>;
  if (!src) return <p className="mt-2 text-xs text-zinc-500">Loading the QR…</p>;
  return (
    <div className="mt-3 flex flex-col items-center gap-1">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="UPI QR code for this venue" className="w-56 max-w-full rounded-xl bg-white p-2" />
      <a
        href={src}
        download="payment-qr.png"
        className="inline-flex min-h-[44px] items-center text-sm font-bold text-[#38bdf8] underline underline-offset-4"
      >
        Save QR image
      </a>
      <p className="text-center text-xs text-zinc-500">
        On this phone? Save the image and open it in your UPI app&apos;s scanner. Check the name before paying, and enter the amount yourself.
      </p>
    </div>
  );
}
