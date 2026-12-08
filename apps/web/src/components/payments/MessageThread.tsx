import type { ComedianBillMessageView } from "@repo/types";

const KIND_LABEL: Record<ComedianBillMessageView["kind"], string> = {
  review_request: "You asked for a review",
  owner_reply: "Venue replied",
  reject_reason: "Venue rejected the payment",
  revision_note: "Venue's note on the new bill",
};

const OWNER_KIND_LABEL: Record<ComedianBillMessageView["kind"], string> = {
  review_request: "The comedian asked for a review",
  owner_reply: "You replied",
  reject_reason: "You rejected the payment",
  revision_note: "Your note on the new bill",
};

const ADMIN_KIND_LABEL: Record<ComedianBillMessageView["kind"], string> = {
  review_request: "The comedian asked for a review",
  owner_reply: "Venue replied",
  reject_reason: "Venue rejected the payment",
  revision_note: "Venue's note on the new bill",
};

// Read-only for now. Message text is ALWAYS rendered as a plain React text node: never as HTML
// or markdown (loophole R22), so markup typed by anyone shows up as inert characters.
export default function MessageThread({ messages, viewer = "comedian" }: { messages: ComedianBillMessageView[]; viewer?: "comedian" | "owner" | "admin" }) {
  const labels = viewer === "owner" ? OWNER_KIND_LABEL : viewer === "admin" ? ADMIN_KIND_LABEL : KIND_LABEL;
  if (messages.length === 0) {
    return <p className="text-sm text-zinc-500">No messages on this bill.</p>;
  }
  return (
    <ul className="grid gap-2">
      {messages.map((m) => (
        <li
          key={m.id}
          className={`rounded-xl border p-3 text-sm ${
            m.author_role === "comedian" ? "border-[#38bdf8]/30 bg-[#38bdf8]/5" : "border-white/10 bg-white/[0.03]"
          }`}
        >
          <p className="text-xs font-semibold text-zinc-400">
            {labels[m.kind]} ·{" "}
            {new Date(m.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}
          </p>
          <p className="mt-1 whitespace-pre-wrap break-words text-zinc-200">{m.body}</p>
        </li>
      ))}
    </ul>
  );
}
