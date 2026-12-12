# Onboarding: from clone to a running app

This guide takes you from a fresh clone to the whole app running on your own laptop, against **your own** Supabase project. Follow the steps in order. Budget about 45 minutes the first time.

> **The one rule that matters most:** use a brand-new Supabase project that you create yourself. Never put the owner's project URL or keys into any env file, and never run a script while your env points at their project. You may be able to see their project in the Supabase dashboard because you are in the organization. Treat it as look-but-don't-touch.

## What this project is

OpenMic Delhi: a place where comedians find open-mic venues and request spots, venue producers list shows and accept requests, and an admin reviews venues. It also has a manual-UPI billing feature.

It is an npm workspaces + Turborepo monorepo:

| Part | What | Port |
|---|---|---|
| `apps/web` | Next.js 16 (App Router, React 19, Tailwind 4) | 3000 |
| `apps/api` | Express 4 + TypeScript, run with `tsx` | 8080 |
| `packages/types` | Shared types, plus two runtime exports (see "Do not touch") | n/a |
| `packages/ui`, `eslint-config`, `typescript-config` | Shared UI and tooling | n/a |
| Supabase | Postgres, Auth, Storage (you create this) | n/a |

---

## 1. Install the tools

- **Node 20.9 or newer** (22 LTS is a good choice). Next 16 and the Supabase client need it. The root `package.json` says `>=18`, which is wrong; ignore it. Check with `node -v`.
- **npm 10** (it ships with Node 20 and 22). Use npm only; there is no pnpm or yarn lockfile.
- **git**, and a Supabase account (you already have access through the organization).
- Optional: Claude Code, if you want to use it the way the owner does (see section 10).

## 2. Clone

There are two repos. The public one is the code. The private one holds the specs, decisions and handoff notes, and lives **inside** the public one's folder as `specs/` (the public repo ignores it).

```bash
git clone <public-repo-url> open-mic-tracker
cd open-mic-tracker
git clone <private-specs-repo-url> specs      # ask the owner for this URL
npm install
git config core.hooksPath .githooks            # turns on the safety hook (see section 11)
```

Both repos were shared with you as a collaborator. If the second clone is refused, tell the owner.

## 3. Create your own Supabase project

In the Supabase dashboard, **New project**. Any name (for example `openmic-dev-yourname`), any region, and save the database password in your password manager.

Then change these settings:

1. **Authentication → Providers → Email → Confirm email: OFF.** Venue-producer signup writes the venue from the browser right after sign-up, which needs an immediate session. With confirmation on, that signup breaks. (The owner turns it back on before going live; you leave it off in dev.)
2. **Project Settings → API:** keep this tab open. You need three values: the project URL, the `anon` key and the `service_role` key.
3. *(Optional, only if you work on payment proofs)* **Storage → New bucket**, **private**, no policies, any name (remember it for step 5).

Keep the `service_role` key secret. It bypasses all security. It goes only in `apps/api/.env`, never in the web app, never in a chat, never in a commit.

## 4. Build the database

The SQL is run by hand in the Supabase **SQL Editor** (left sidebar). There is no local database. Paste one file, press Run, check for an error, then move to the next.

**Run each file as its own query.** Some files add values to an enum and must not share a transaction with the next file.

### 4a. Base files, in this order

All in `apps/api/src/db/`:

1. `schema.sql`
2. **The enum rename (extra step, see the warning below):**
   ```sql
   ALTER TYPE user_role RENAME VALUE 'venue_owner' TO 'venue_producer';
   ```
3. `functions.sql`
4. `rls.sql`
5. `seed.sql` (10 sample venues and some old-style shows)

### 4b. Migrations

Run **every file** in `apps/api/src/db/migrations/`, in the order the folder lists them (alphabetical order is the right order; the letter versions such as `017b`, `022b`, `031c`, `034b`, `036b` come right after their number). That is `001` up to `037`, 47 files. Do not skip any, even ones that look unrelated. Do not apply them out of order.

### 4c. The sign-up trigger (extra step, see the warning below)

After migration `022b` has been applied (it creates `handle_new_user()`), run this once:

```sql
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
```

### Warning: known gap in the repo's SQL (read this)

The repo's SQL does **not** fully reproduce the owner's live database. Two things were done by hand in the dashboard long ago and are in no file:

- The live `user_role` enum has `venue_producer`, but `schema.sql` creates `venue_owner`. Migration 022b and the whole app expect `venue_producer`. That is why step 4a.2 exists.
- The trigger that creates a `users` row when someone signs up through Supabase Auth is not in any file. That is why step 4c exists.

Those two steps are **a best guess and have not been tested on a blank project.** There may be other differences nobody has found yet. If any migration errors, **stop, do not fix it by guessing**. Copy the exact error and the file name, and ask the owner. The owner can give you a schema-only dump of the real database as a better starting point. If a migration fails halfway, the cleanest recovery is to delete the Supabase project, make a new one, and start again.

### Quick check

Run this in the SQL editor. You should see a row for `billing_settings` and 10 venues:

```sql
select (select count(*) from venues) as venues, (select count(*) from billing_settings) as billing_rows;
```

## 5. Create the env files

Two files, both ignored by git. Copy the templates and fill in your project's values:

```bash
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env.local
```

**`apps/api/.env`** (no quotes, no spaces around `=`):

| Variable | Value |
|---|---|
| `SUPABASE_URL` | your project URL |
| `SUPABASE_ANON_KEY` | your `anon` key |
| `SUPABASE_SERVICE_ROLE_KEY` | your `service_role` key |
| `PORT` | leave at `8080` (the web app's proxy is hard-wired to it) |
| `CORS_ORIGIN` | leave empty (`http://localhost:3000` is always allowed) |
| `PAYMENT_PROOF_BUCKET` | your private bucket's name, or leave empty (proof uploads then answer 503, which is fine unless you work on them) |

You can ignore or delete everything in that file about `BILLING_GATEWAY` and `RAZORPAY_*` (see section 8).

**`apps/web/.env.local`:**

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | same project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | same `anon` key |
| `NEXT_PUBLIC_API_URL` | **delete this line.** If it is unset, the web app calls `/api/...` on its own origin and Next forwards it to the API, which also works from a phone on your Wi-Fi. |

Anything starting with `NEXT_PUBLIC_` is sent to the browser. Never put a secret there.

## 6. Run it

```bash
npm run dev
```

This starts the web app on http://localhost:3000 and the API on http://localhost:8080.

Check the API is alive: open http://localhost:8080/api/health. Then open http://localhost:3000.

Notes:

- The API reads `.env` **only at start**. After changing a value, stop and restart `npm run dev`.
- Run one API only. If port 8080 is busy, something else (an old dev server) is using it.
- To run just one app: `cd apps/web && npm run dev` or `cd apps/api && npm run dev`.

## 7. Make one test account per role

Use the real sign-up screen at http://localhost:3000/auth. Use any email (it does not need to be real, because confirmation is off) and a password of 6 or more characters.

| Role | How |
|---|---|
| **Comedian** | Sign up as a comedian. |
| **Venue producer** | Sign up as a venue producer (a second email). This also creates their venue in **pending** state. |
| **Admin** | Sign up a third account as a comedian, then in the SQL editor promote it: `update users set role = 'admin' where email = 'your-admin-email';` Signup can never create an admin, by design. |

Then, to see the whole flow:

1. Sign in as the admin and open `/admin/venues`. **Approve** the new venue. (Until then, its owner cannot add shows.)
2. Sign in as the producer and add a show with some spots from the dashboard.
3. Sign in as the comedian, find that venue and request a spot.
4. As the producer, accept the request.

Sample data note: `seed.sql` venues have no owner, and most of them start hidden, so the comedian side may look sparse until you approve and create your own.

Use a private window or a different browser for each role, because the session is stored in the browser.

## 8. What to ignore

- **Razorpay, webhooks, ngrok.** The payment gateway work is **paused**. No code in `apps/` listens for webhooks or uses a tunnel. With `BILLING_GATEWAY` unset (or `none`), the API start-up check does nothing at all, so the app starts fine with no Razorpay config.
- **Billing is a separate, finished feature** (manual UPI: venue owners send bills, comedians pay outside the app and submit proof). It is switched on or off in the database by an admin and is **off in a fresh project**. You can ignore it unless your task is about payments. If it is, read `specs/payments-manual-upi.md` first.
- **`/debug-payments-preview` and `/debug-spot-card-preview`.** Developer preview pages, to be removed later.
- **`README.md` details.** Its schema tables and migration range (it says `001` to `028`) are out of date. This file wins.

## 9. Before you open a pull request

Run these from the repo root:

```bash
npm run lint
npm run check-types
```

- There are **no automated tests** in this repo. Verify your change by hand in the browser, for each role it touches.
- `npm run lint` uses `--max-warnings 0`. One warning in `ComedianHomeContent.tsx` (`setVenues`) is old and known. Anything new from you is not OK.
- The API has no tsconfig, so `check-types` skips it. If you touched `apps/api`, run:
  ```bash
  cd apps/api && npx tsc --noEmit --strict --target es2022 --module nodenext --moduleResolution nodenext --esModuleInterop --skipLibCheck src/index.ts
  ```
  Expect the **13 old errors** and nothing new.
- If you touched `packages/types`, also start the API and open `/api/health`. `next build` passing does not prove the API still starts.
- `npm run build` is not a reliable check for the API. Only dev mode (`tsx`) is supported.

## 10. How we work (the process)

`CLAUDE.md` in the repo root holds the working rules. Claude Code reads it automatically, and it applies to you too. Its text says "I" and "the user" meaning the project owner. While you are working, **you** are that person for your own session. The short version:

1. **Read first.** Read `specs/handoff.md`, then the spec for the area you are working on (`specs/`). In Claude Code, `/resume` does this for you and stops.
2. **Investigate before you change anything**, then write the plan in chat and **wait for your own "go"** before editing files.
3. **Small steps.** One feature or fix at a time, tight scope. Don't tidy unrelated code on the way.
4. **Explain commands.** Before running a terminal command, say what it does and why.
5. **Update the spec in the same change.** Specs live in the private repo: edit the right file in `specs/`, and add a few lines to `specs/decisions.md` for any decision.
6. **Show the diff before committing:** `git diff --stat` for the code, and `git -C specs diff --stat` for the specs, and list new files (`--stat` hides them).
7. **Say plainly what you did and did not verify.**
8. **Commit only when you decide to.** Never stash, reset or check out someone else's uncommitted work.
9. **Branch and PR.** Work on a branch (`feature/…`, `fix/…`, `chore/…`) and open a pull request to `main` for the owner to review, unless the owner tells you otherwise. The specs repo is committed separately with `git -C specs …`.
10. **Wrap up each session** with `/handoff` (in Claude Code) or by hand: update `specs/handoff.md` with what was done, decisions, open questions, the exact next action, any migrations written and whether they were applied, and any test data left in your database.

Database changes:

- Migrations are numbered. Look at the last file in `apps/api/src/db/migrations/` and use the next number (letters like `031a` exist for splits).
- Changes must be **additive and backward compatible**.
- Every new SQL function must end with `REVOKE EXECUTE ON FUNCTION … FROM PUBLIC, anon, authenticated;` and `GRANT EXECUTE … TO service_role;` (functions are callable by everyone by default).
- Apply a migration to **your** Supabase project by hand in the SQL editor, then say clearly in your PR that it is **unrun on the owner's database**. The owner applies it there.
- Any test data you create in your database gets a `TEST – ` name prefix, and you delete it afterwards, including the `users` rows (deleting an auth user does not remove them).

## 11. Public repo safety

The code repo is **public**. The pre-commit hook (turned on in step 2) refuses commits that look like keys, tunnel addresses, real UPI handles or new images and PDFs outside `apps/web/public/`.

- Never commit: `.env` files, any key or token, real UPI IDs, QR codes, payment screenshots, or business detail (rates, plans, traction numbers).
- Only the two `.env.example` files are tracked, with placeholders.
- Commit messages and code comments must carry no business detail.
- Notes with sensitive detail go in the private `specs/` repo, not the public one.
- Test fixtures use fake handles ending in `@fakebank`.

## 12. Do not touch (without asking the owner)

- The owner's Supabase project, keys, or any env value that isn't yours.
- The paused Razorpay/billing-gateway code (`apps/api/src/billing/`) and the `RAZORPAY_*` variables.
- **Existing migrations.** Add a new one, never edit an old one.
- `deriveDisplayStatus` in `packages/types/index.ts`: it must stay defined in that file. A re-export from a sibling file crashes the API at start-up. Don't add runtime exports to `packages/types` casually.
- `apps/web/src/components/Sidebar.tsx`, for admin work.
- The browser storage keys `openmic_user`, `openmic_users` and `openmic_sidebar_collapsed` (localStorage) and `openmic_bill_reminder_seen` (sessionStorage). Do not rename them.
- The locked design treatments in the specs (for example the navy `RequestsPanel` in `specs/venue-dashboard.md` §5.3, and the toast rules in `specs/toast-notification-spec.md`). Read the relevant spec before changing any UI.
- The admin rules: address is never selected, shown, searched or edited in admin code, and there is no "verified" feature.
- `.githooks/pre-commit` and `.gitignore` safety rules.

## 13. Handy things to know

- **Two systems for shows.** "System 1" is the old `shows` and `bookings` tables (kept, but booking is blocked for non-public venues). "System 2" is `venue_shows`, `spots` and `spot_requests`, which is what the app is built on now. Billing and admin stats cover System 2 only. New work almost always means System 2.
- **A venue's status** (pending, approved, changes requested, rejected, plus hidden and suspended) comes from one function, `deriveDisplayStatus`. A comedian cannot open a hidden venue's page, so to test booking you need a visible, approved venue.
- **Modals:** put a `ModalShell` inside `<main>`, never directly under `.layout-root` and never inside a `glass-panel`.
- **Styling:** global CSS classes are unlayered and beat Tailwind utilities (for example `.cta` zeroes margin and padding; wrap it for spacing).
- **Admin calls from the web** use `authorizedFetch` in `src/lib/apiClient.ts`. Admin routes live below the default-deny guard in the API.
- **Check scripts** in `specs/checks/` write `TEST – ` data to whatever database your `apps/api/.env` points at. Read a script before running it. With your own project that is fine; they must never run against the owner's.

## 14. When something goes wrong

| Symptom | Likely cause |
|---|---|
| API exits at start with "Missing SUPABASE_URL or SUPABASE_ANON_KEY" | `apps/api/.env` missing or has typos (quotes, spaces) |
| Web page loads but every call fails | API not running, or `PORT` is not 8080 |
| "Not allowed by CORS" | web is not on port 3000, or a stale dev server holds the port |
| Signup works but the profile page errors or the user has no row | the step 4c trigger is missing |
| Signup as venue producer fails or gives a venue error | "Confirm email" is still on, or step 4a.2 (enum rename) was skipped |
| A `permission denied` from the database on a function | a migration was skipped, or a new function is missing its `GRANT` to `service_role` |
| Proof upload answers 503 | `PAYMENT_PROOF_BUCKET` is unset |
| Changed `.env` and nothing happened | restart the API |
| Venue photos rejected | photo URLs are checked against an allowlist in `packages/types/photoHosts.js`; use an allowed host, and ask the owner before changing it |

## 15. Handing back at the end

When your time on the project is over:

1. **Everything is on a branch or PR**, with nothing important left only on your laptop.
2. **`specs/handoff.md` is current:** what is done, what is half-done, decisions made (also in `specs/decisions.md`), open questions with your recommendation, and the exact next action.
3. **Migrations listed:** each new file, and whether it is applied only to your project (the owner still has to apply it to theirs).
4. **Specs updated** for every change, committed in the private repo.
5. **No secrets anywhere.** Your env files are untracked. Check with `git status` and `git -C specs status`.
6. **Your Supabase project:** tell the owner whether it can be deleted. Don't hand over its keys.
7. A short written summary: what changed, what you tested, what you did **not** test, and any surprises.

---

*If something in this guide is wrong or missing, fix it in a small PR. The next person will thank you.*
