"use client";

import { useState } from "react";

import type { Spot } from "@repo/types";

import BrandMark from "@/components/BrandMark";
import CtaButton from "@/components/CtaButton";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { useOwnerVenueStatus } from "@/hooks/useOwnerVenueStatus";
import { useVenueShows } from "@/hooks/useVenueShows";
import type { AuthUser } from "@/lib/auth";

import AddShowForm from "./AddShowForm";
import BillingSection from "./billing/BillingSection";
import CancelShowDialog from "./CancelShowDialog";
import CancellationWindowSection from "./CancellationWindowSection";
import EditShowForm from "./EditShowForm";
import RequestsPanel from "./RequestsPanel";
import VenueDetailsModal, { type VenueDetailsMode } from "./VenueDetailsModal";
import VenueShowsListSection from "./VenueShowsListSection";
import VenueNoticesSection from "./VenueNoticesSection";
import VenuePhotosSection from "./VenuePhotosSection";
import ReservedSection from "./reserved/ReservedSection";
import VenueStatusSection from "./VenueStatusSection";

interface VenueProducerDashboardProps {
  user: AuthUser;
}

export default function VenueProducerDashboard({ user }: VenueProducerDashboardProps) {
  const { shows, isLoading, refetch: refetchShows, createShow, editShow, cancelShow } = useVenueShows();
  const [showAddForm, setShowAddForm] = useState(false);
  const [requestsSpotId, setRequestsSpotId] = useState<string | null>(null);
  const [editShowId, setEditShowId] = useState<string | null>(null);
  const [cancelShowId, setCancelShowId] = useState<string | null>(null);
  const { status, refetch: refetchStatus, saveDetails, resubmit, saveCancelCutoff } = useOwnerVenueStatus();
  const { updateUser } = useAuth();
  const { showToast } = useToast();
  const [detailsMode, setDetailsMode] = useState<VenueDetailsMode | null>(null);
  const [listVersion, setListVersion] = useState(0);

  // Cosmetic only: the server rejects show creation for a venue that cannot
  // operate regardless. Stays enabled until the status has loaded.
  const addDisabled = status !== null && !status.can_operate;

  // "View Requests" is per pool (a spots.id), while Edit/Cancel act on the
  // whole show — so the requests panel is looked up across every show's
  // three pools rather than by show id. See specs/venue-dashboard.md §9.4.
  const requestsSpot: Spot | null =
    shows
      .flatMap((s) => [s.busking, s.non_busking, s.hosting])
      .find((pool): pool is Spot => pool?.id === requestsSpotId) ?? null;
  const editShowTarget = shows.find((s) => s.id === editShowId) ?? null;
  // Cosmetic only, like addDisabled: the server refuses search and adds for an unapproved venue.
  const canSearch = status === null || status.can_operate;

  return (
    <>
      <section className="px-4 pt-12 text-center">
        <h1>
          <BrandMark variant="hero" />
        </h1>
        <p className="mt-3 text-base md:text-lg text-zinc-400">
          Welcome back, <span className="font-bold text-white">{user.venueName ?? user.name}</span>
        </p>
      </section>

      <VenueStatusSection status={status} onEditDetails={setDetailsMode} />

      <CancellationWindowSection
        status={status}
        onSave={saveCancelCutoff}
        onSaved={() => showToast("Cancellation window saved.")}
      />

      <section className="mt-6 px-4 md:px-6 text-center md:text-left">
        <CtaButton type="button" disabled={addDisabled} onClick={() => setShowAddForm(true)}>
          + Add new shows
        </CtaButton>
        {addDisabled ? (
          <p className="mt-2 font-[family-name:var(--font-cormorant)] text-base italic text-zinc-400">
            {status?.is_suspended
              ? "Adding shows is paused while your venue is suspended."
              : "Adding shows unlocks once your venue is approved."}
          </p>
        ) : null}
      </section>

      <ReservedSection
        key={listVersion}
        canSearch={canSearch}
        onSaved={() => showToast("Reserved list saved.")}
      />

      <VenueNoticesSection />

      <VenuePhotosSection />

      <BillingSection />

      <VenueShowsListSection
        shows={shows}
        isLoading={isLoading}
        onViewRequests={(spotId) => setRequestsSpotId(spotId)}
        onEditShow={(showId) => setEditShowId(showId)}
        onCancelShow={(showId) => setCancelShowId(showId)}
      />

      {showAddForm ? (
        <AddShowForm
          onSubmit={async (input) => {
            const result = await createShow(input);
            // The dashboard card re-reads the list this show may have changed.
            if (result.success && input.reserved) setListVersion((v) => v + 1);
            return result;
          }}
          onClose={() => setShowAddForm(false)}
          canSearch={canSearch}
        />
      ) : null}

      {editShowTarget ? (
        <EditShowForm
          show={editShowTarget}
          onSubmit={editShow}
          onClose={() => setEditShowId(null)}
          canSearch={canSearch}
        />
      ) : null}

      {requestsSpot ? (
        <RequestsPanel
          spotId={requestsSpot.id}
          spotAvailableSpots={requestsSpot.available_spots}
          spotDate={requestsSpot.date}
          spotStartTime={requestsSpot.start_time}
          spotEndTime={requestsSpot.end_time}
          onClose={() => setRequestsSpotId(null)}
          onChanged={refetchShows}
        />
      ) : null}

      {detailsMode && status ? (
        <VenueDetailsModal
          status={status}
          mode={detailsMode}
          onSave={saveDetails}
          onResubmit={resubmit}
          onDone={({ mode, saved }) => {
            setDetailsMode(null);
            // The welcome line and profile read the name from the stored user.
            if (saved.name !== user.venueName) {
              updateUser({ venueName: saved.name });
            }
            void refetchStatus();
            showToast(mode === "resubmit" ? "Sent back for review." : "Details saved.");
          }}
          onClose={() => setDetailsMode(null)}
        />
      ) : null}

      {cancelShowId ? (
        <CancelShowDialog
          onConfirm={(message) => cancelShow(cancelShowId, message)}
          onClose={() => setCancelShowId(null)}
        />
      ) : null}
    </>
  );
}
