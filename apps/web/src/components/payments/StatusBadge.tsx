import { TONE_CLASS, type BadgeTone } from "./format";

export default function StatusBadge({ text, tone }: { text: string; tone: BadgeTone }) {
  return (
    <span className={`inline-flex items-center rounded-full border px-3 py-1 text-[11px] font-semibold ${TONE_CLASS[tone]}`}>{text}</span>
  );
}
