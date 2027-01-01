"use client";

import { useRouter } from "next/navigation";

import BrandMark from "@/components/BrandMark";
import RemindersSection from "@/components/dashboard/RemindersSection";
import HomeBillsCard from "@/components/payments/HomeBillsCard";
import ReminderModal from "@/components/payments/ReminderModal";
import { useComedianBookings } from "@/hooks/useComedianBookings";
import { useBillReminder } from "@/hooks/useBillReminder";
import { useMyBills } from "@/hooks/useMyBills";
import { useMySpotRequests } from "@/hooks/useMySpotRequests";

export default function ComedianHomeContent() {
  const router = useRouter();
  const { bills, isLoading: isBillsLoading } = useMyBills();
  const actionBills = bills.filter((b) => b.needs_action);
  const reminder = useBillReminder(actionBills, isBillsLoading);
  const { bookings, isLoading: isBookingsLoading, cancelBooking, declineBooking } =
    useComedianBookings();
  const { spotRequests, isLoading: isSpotRequestsLoading, cancelSpotRequest } = useMySpotRequests({ refreshOnFocus: true });

  return (
    <>
      <section className="px-4 pt-12 text-center">
        <h1>
          <BrandMark variant="hero" />
        </h1>
        <p className="mt-3 text-base md:text-lg">
          <span className="font-normal italic text-[#38bdf8] font-[family-name:var(--font-playfair)]">
            Take a stand
          </span>
          <span className="text-zinc-400 font-[family-name:var(--font-inter)]">,</span>
          <span className="text-zinc-400 font-[family-name:var(--font-inter)]"> and find your </span>
          <span className="font-bold text-white font-[family-name:var(--font-inter)]">spot.</span>
        </p>
      </section>

      <HomeBillsCard bills={actionBills} onViewAll={() => router.push("/payments")} />

      <RemindersSection
        bookings={bookings}
        isLoading={isBookingsLoading}
        onCancel={cancelBooking}
        onDecline={declineBooking}
        spotRequests={spotRequests}
        isSpotRequestsLoading={isSpotRequestsLoading}
        onCancelSpotRequest={cancelSpotRequest}
      />

      {reminder.show ? (
        <ReminderModal
          bills={actionBills}
          onView={() => {
            reminder.dismiss();
            router.push("/payments");
          }}
          onLater={reminder.dismiss}
        />
      ) : null}
    </>
  );
}
