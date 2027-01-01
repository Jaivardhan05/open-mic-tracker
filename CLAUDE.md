# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Session Handoff
- The handoff file is specs/handoff.md, not the repo root. The payments spec and decisions log are also under specs/ (specs/decisions.md).
- At the start of a session, read specs/handoff.md and the relevant spec before doing anything else. The /resume and /handoff commands (in .claude/skills/) do the detailed steps; don't duplicate those steps here.
- When asked to save progress, update specs/handoff.md and mark uncommitted work clearly. Do NOT commit unless I explicitly ask. Give me the git commands to run instead.
- This repo is public. Never write secrets, key values, tokens, or tunnel/ngrok domains into the handoff or any spec. Variable names are fine, values are not.

## Commands

```bash
# Install all workspace dependencies
npm install

# Start both web (port 3000) and API (port 8080) in parallel
npm run dev

# Build all apps
npm run build

# Typecheck all apps (Next.js typegen + tsc --noEmit)
npm run check-types

# Lint all apps
npm run lint

# Format all files
npm run format

# Run only web or only API
cd apps/web && npm run dev
cd apps/api && npm run dev   # uses tsx watch
```

There are no tests configured in this repo yet.

## Architecture

This is a **Turborepo npm workspace monorepo** with two apps and three shared packages:

```
apps/api/     – Express 4 backend (Node + TypeScript, tsx watch in dev)
apps/web/     – Next.js 16 App Router frontend (React 19, Tailwind 4)
packages/
  types/      – Shared TypeScript interfaces consumed by both apps, plus two runtime exports (see below)
  ui/         – Shared React UI primitives
  eslint-config/ / typescript-config/ – Shared tooling configs
```

### Shared types (`packages/types`)

Mostly types, but it has **two runtime exports** and is `"type": "module"` (the API runs as ESM under `tsx`): `deriveDisplayStatus` (the venue display-status rule, **must stay defined in `index.ts`**; a re-export from a sibling file crashes the API at startup) and `photoHosts.js` (+ `.d.ts`; the photo URL host allowlist and validator, imported by deep path `@repo/types/photoHosts.js` because the package has no `exports` map; it also feeds `next/image` `remotePatterns` in `apps/web/next.config.js`, which has `transpilePackages: ['@repo/types']`). `next build` passing does not prove the API still starts, so after any change here also start the API and hit `/api/health`. Do not add runtime exports casually.

### API (`apps/api`)

Entry point is `src/index.ts`. Routes are defined inline there (not in a separate router directory). Key areas:

- `src/lib/supabase.ts` – Exports `supabase` (anon client) and `supabaseAdmin` (service-role client)
- `src/payments/` – billing routes registered from `index.ts`: `owner.ts` (`/api/owner/billing`, venue producers) and `me.ts` (`/api/me/*`, comedians: bills, billing status, notifications), plus `decisions.ts` (owner's sent bills, accept, reject), `review.ts` (review, reply, revise, clear, admin request), `billReads.ts` (reads that follow a bill's revisions), `upload.ts` (`POST /api/me/bills/:id/submit`, `GET /api/billing/files/:fileId/url`), `proofStorage.ts` (image re-encoding and the private bucket) `admin.ts` (`/api/admin/payments/*`, registered after the `/api/admin` guard, which authorises it) and `rateLimits.ts` (in-memory per-user limits on the billing routes), `qr.ts` with `qrImage.ts` (the venue's payment QR: upload checks, signed links, admin removal; rules in migration 040), `dues.ts` (the dues block: `/api/owner/billing/dues`, `/api/me/dues-status`; its admin routes are in `admin.ts`), `accounts.ts` (admin account deactivation and email unlinking: `/api/admin/accounts/*`, `/api/admin/dues-overrides`). `requireUser` refuses deactivated accounts. The dev server reads `.env` only at start, so restart it after changing a value
- `src/httpErrors.ts` – `sendDbError` answers every failed database call (never send `error.message` to a client), plus the JSON 404 and the last error handler. `app.param('id')` refuses any `:id` that is not a UUID. Request limits are in `payments/rateLimits.ts`: in memory, or shared through the database with `hourlyLimit` (migration 043)
- `src/venuePhotos.ts` – owner venue photos (`/api/owner/venue/photos`): upload to the public bucket, reorder and delete; the list is `venues.photos`
- `src/reserved.ts` – reserved comedians: `/api/owner/reserved*` (search, venue list, one show's list) and `/api/me/reserved/venues/:id`. `POST /api/venue-shows` takes an optional `reserved` list. The rules live in migration 039, not in the routes
- `src/db/` – base SQL applied manually to Supabase: `schema.sql` → `functions.sql` → `rls.sql` → `seed.sql`. These base files are **not** kept in sync with later changes: the live schema is those files plus every file in `src/db/migrations/` (`001`…`045`, including `029b`, `031a`, `031b`, `031c`, `031d`, `034b` and `036b`, run in order by hand in the Supabase SQL editor; SQL cannot run locally, so a migration is unrun until the user applies it).
- Admin routes live below `app.use('/api/admin', requireUser, requireRole('admin'))` (default-deny). Put new admin routes under it. Venue state changes go through `SECURITY DEFINER` RPCs called with `supabaseAdmin`; **every new function must `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated` and `GRANT` to `service_role`** (new functions are executable by everyone by default).
- `npm run check-types` covers the API too (`apps/api/tsconfig.json`). Keep it at zero errors: Vercel type-checks the API while building and refuses to deploy on any error. `npm run build` bundles the API with esbuild into `dist/index.js` (`@repo/types` is bundled in, npm packages are not) and `npm start` runs it; the build does not check types.

### Web (`apps/web`)

Uses the Next.js **App Router**. Routes live in `app/`:

| Route | Role |
|---|---|
| `app/page.tsx` | Login / landing |
| `app/home/` | Role-aware home: comedian feed, venue producer dashboard, or admin entry point (`AdminHomeContent`: two stat tiles linking to `/admin/venues`) |
| `app/venues/` | Venue listings and `venues/[id]` detail |
| `app/admin/venues/` | Admin Page A: venue list with status tiles, search and city filter, review actions |
| `app/admin/venues/[id]/` | Admin Page B: one venue's dossier (situation, next actions, Pulse stats, editable profile) |
| `app/profile/` | Profile and `profile/edit` |
| `app/payments/` | Comedian bills and notices |
| `app/support/` | Support page |
| `app/welcome/` | First-time step of a new Google account (type, name, phone, venue name); `SetupGate` sends unfinished accounts here |
| `app/auth/` | Auth page (logged-out visitors, including blocked admin URLs, are sent here) |

(`/admin-dashboard` and `/venue-dashboard` no longer exist.) `app/admin/layout.tsx` is the admin guard: it asks `GET /api/admin/me`, sends logged-out users to `/auth` and non-admins to the standard 404, and mounts no admin UI until the server says yes.

Shared client-side code lives in `src/`:

- `src/context/AuthContext.tsx` – React context wrapping `AuthProvider`; exposes `useAuth()` hook
- `src/lib/auth.ts` – Auth helpers; user session stored in **localStorage** under key `openmic_user`
- `src/lib/supabaseClient.ts` – Browser Supabase client (uses `NEXT_PUBLIC_*` env vars); `src/lib/apiClient.ts` – `authorizedFetch` (sends the Supabase bearer token; use it for every admin call)
- `src/components/` – `Navbar`, `Sidebar` (never change for admin work), `VenueCard`, `VenueDetailSheet`, `BrandMark`, `CtaButton`, `ModalShell` (the shared modal chrome); feature folders `admin/` (venue review, suspend, edit, Pulse), `venue-dashboard/` (its `reserved/` holds the reserved-comedian list UI; state in `src/hooks/useReservedList.ts`), `dashboard/`, `profile/`, `venues/`, `payments/`; the owner billing UI is `venue-dashboard/billing/`
- Modal placement: render a `ModalShell` inside `<main>`, never as a direct child of `.layout-root` (global CSS forces `position: relative` there) and never inside a `glass-panel` (its backdrop filter clips the fixed overlay)
- `src/hooks/` – data hooks such as `useAdminVenueList`, `useAdminVenue`, `useAdminVenueStats`, `useOwnerVenueStatus`

### Auth model

`AuthUser` has a `role` field: `"comedian" | "venue_producer" | "admin"`. Session is persisted in localStorage; `AuthContext` hydrates from it on mount. New accounts come from Google only (a Before User Created hook, migration 045, refuses the rest); older accounts can also log in with a password. `users.onboarded_at` is NULL until the first-time step (`POST /api/me/onboarding`) is done, and `requireUser` refuses such an account everywhere else. That step is the only place a venue is created. Supabase Auth is used for actual sign-in; the local `AuthUser` object is a mirror stored via `setCurrentUser()`.

A venue has a review status (`pending | approved | changes_requested | rejected`) plus independent hide and suspend flags; the single status shown in the UI comes from `deriveDisplayStatus` (suspended > hidden-if-approved > review status). `venues.admin_approved` is kept equal to `review_status = 'approved'` by a CHECK, so older filters still work. Public reads use "approved, active, not hidden, not suspended" (`publicVenueFilters` in the API, mirrored in RLS). An admin is made by promoting an existing account with the service role or SQL editor: the `users.role` column is protected from client writes and signup can never create an admin.

### Specs and decisions

`specs/` holds one spec per feature, but it is its **own private git repo**, cloned into this folder and ignored by this (public) repo. The admin venue work is `specs/admin-venue-management.md` (a section per step, what was verified and what was not) and `specs/decisions.md` (short decision log; add a few lines per decision). Update the spec in the same change as the code, as a separate commit in the private repo (`git -C specs ...`; show `git -C specs diff --stat` next to the code diff). This repo is public: commit messages, code comments and this file must carry no business detail (rates, plans, traction numbers).

### Styling

Tailwind CSS v4 with PostCSS. Four Google Fonts are loaded as CSS variables in `app/layout.tsx`: `--font-inter`, `--font-playfair`, `--font-bebas`, `--font-cormorant`. Global styles in `app/globals.css`.

## Environment Variables

`.env` for `apps/api`, `.env.local` for `apps/web`.

| Variable | App | Purpose |
|---|---|---|
| `SUPABASE_URL` | api | Supabase project URL |
| `SUPABASE_ANON_KEY` | api | Supabase anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | api | Admin/privileged operations |
| `PORT` | api | API port (default 8080) |
| `PAYMENT_PROOF_BUCKET` | api | Name of the private Storage bucket for payment proofs; uploads answer 503 when unset |
| `PAYMENT_QR_BUCKET` | api | Name of the private Storage bucket for venue payment QR images; uploads answer 503 when unset |
| `VENUE_PHOTO_BUCKET` | api | Name of the public Storage bucket for venue photos; uploads answer 503 when unset |
| `CORS_ORIGIN` | api | Additional allowed frontend origin; required once hosted (the site's address) |
| `NEXT_PUBLIC_SUPABASE_URL` | web | Supabase URL for browser client |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | web | Supabase anon key for browser client |
| `NEXT_PUBLIC_API_URL` | web | API base URL; leave unset so calls go to `/api` on the site itself |
| `API_PROXY_TARGET` | web | Where `next.config.js` forwards `/api` (default `http://localhost:8080`); read at build time, required on Vercel |
| `BILLING_GATEWAY` | api | Payment gateway switch. The Razorpay gateway is **PAUSED**: unset or `none` = the billing start-up check does nothing; `razorpay` re-enables it |
| `RAZORPAY_KEY_ID` | api | (paused) Razorpay API key id (`rzp_test_…` in test mode, `rzp_live_…` in live) |
| `RAZORPAY_KEY_SECRET` | api | (paused) Secret of that key pair, used to call the Razorpay API |
| `RAZORPAY_WEBHOOK_SECRET` | api | (paused) Secret that verifies Razorpay webhook signatures (the string set in the dashboard webhook form) |
| `RAZORPAY_MODE` | api | (paused) `test` or `live`; must agree with the key id prefix |
| `BILLING_CRON_SECRET` | api | (paused) Shared secret for the internal billing reconcile call |

The real values of these variables live in the untracked env files (`apps/api/.env`, `apps/web/.env.local`) and must never be printed, logged or committed; `apps/api/.env.example` and `apps/web/.env.example` hold names and placeholders only. Razorpay variables are API-only, never `NEXT_PUBLIC_*`.

## Conventions
- Before running any bash/terminal command, give a one-line explanation of what that specific command does and why, so the user knows what's running and can judge if it's needed.
- Work in small steps: plan in chat first, wait for "go", update the spec alongside the code, show `git diff --stat` (listing new files, which `--stat` omits), and say plainly what was and was not verified. The user commits; never stash, reset or check out uncommitted work.
- There is no staging database. Live checks run against the real Supabase project: create fixtures with a `TEST – ` name prefix using the service role, never touch real venues or users, and delete everything afterwards, **including the `users` rows** (`auth.admin.deleteUser` does not remove them). Never write credentials into a file git can see.
- Payment data never enters this public repo: real UPI IDs, QR images and payment screenshots are never committed, and test fixtures are generated at run time with fake handles (a non-real suffix). A tracked `.githooks/pre-commit` blocks keys, tunnel addresses, real-looking UPI handles and new images or PDFs outside the asset folders; turn it on once per clone with `git config core.hooksPath .githooks`.
- Rules that stand for the admin venue feature: address is never selected, shown, searched or edited in admin code; no "verified" feature; DB changes are additive and backward compatible.

## Edit Scope
- When I say a task is 'investigation-only' or 'read-only', do not edit any file except the one(s) I name explicitly (usually `specs/handoff.md`).
- When I ask a yes/no question, answer yes or no first with a brief reason. Don't write files or give long explanations unless I ask.

## Shell Environment (macOS + zsh)
- Use `sed -i ''` (BSD sed), or use Python for in-place edits.
- Quote globs in zsh (e.g. `grep -r 'foo' --include='*.ts'`), because unmatched globs error out.
- Use absolute paths or `cd` explicitly. Don't assume the working directory persisted.

## Billing / Migrations
- Migrations are numbered sequentially (e.g. 029, 029b, 031d, 032). Check the latest number before creating a new one.
- Billing docs containing sensitive details belong in the private `specs/` repo. Never add them to the public repo.