import CtaButton from "@/components/CtaButton";
import type { ReservedDraft } from "@/hooks/useReservedList";

import ReservedEditor from "./ReservedEditor";

interface ReservedDisclosureProps {
  open: boolean;
  onOpen: () => void;
  draft: ReservedDraft;
  canSearch: boolean;
  disabled?: boolean;
  /** Says which shows a saved change applies to. */
  note: string;
}

// The entry point at the bottom of the add-show and edit-show modals. The parent owns the draft,
// so it can save it together with the show.
export default function ReservedDisclosure({ open, onOpen, draft, canSearch, disabled, note }: ReservedDisclosureProps) {
  return (
    <div className="flex flex-col gap-3 border-t border-white/[0.06] pt-5">
      {open ? (
        <>
          <p className="font-[family-name:var(--font-bebas)] text-base uppercase tracking-[0.08em] text-zinc-200">
            Who can apply for hosting and non-busking spots
          </p>
          <p className="text-xs text-zinc-400">{note}</p>
          <ReservedEditor draft={draft} canSearch={canSearch} disabled={disabled} />
        </>
      ) : (
        <div>
          <CtaButton type="button" className="text-left" onClick={onOpen}>
            Edit comedians who can apply for hosting and non-busking spots
          </CtaButton>
        </div>
      )}
    </div>
  );
}
