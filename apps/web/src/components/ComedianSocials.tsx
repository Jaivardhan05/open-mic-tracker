import {
  GmailIcon,
  InstagramIcon,
  XIcon,
  YouTubeIcon,
} from "@/components/profile/flashcards/BrandIcons";
import { safeHttpUrl, safeMailto } from "@/lib/safeLinks";

interface ComedianSocialsProps {
  instagramUrl: string | null | undefined;
  xUrl: string | null | undefined;
  youtubeUrl: string | null | undefined;
  contactEmail: string | null | undefined;
}

/** A comedian's four social links as icons; a missing one is shown dimmed. */
export default function ComedianSocials({ instagramUrl, xUrl, youtubeUrl, contactEmail }: ComedianSocialsProps) {
  const socials = [
    { key: "instagram", href: safeHttpUrl(instagramUrl), Icon: InstagramIcon, label: "Instagram" },
    { key: "x", href: safeHttpUrl(xUrl), Icon: XIcon, label: "X" },
    { key: "youtube", href: safeHttpUrl(youtubeUrl), Icon: YouTubeIcon, label: "YouTube" },
    { key: "contact", href: safeMailto(contactEmail), Icon: GmailIcon, label: "Email" },
  ] as const;

  return (
    <div className="mt-2 flex items-center gap-3">
      {socials.map(({ key, href, Icon, label }) =>
        href ? (
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={label}
            className="flex h-7 w-7 items-center justify-center text-white transition-colors hover:text-[#38bdf8]"
          >
            <Icon className="h-4 w-4" />
          </a>
        ) : (
          <span
            key={key}
            role="img"
            aria-label={`${label} not linked`}
            className="flex h-7 w-7 items-center justify-center text-zinc-700"
          >
            <Icon className="h-4 w-4" />
          </span>
        )
      )}
    </div>
  );
}
