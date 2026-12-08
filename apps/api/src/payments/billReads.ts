import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  BillLineOwnerCancelCategory,
  BillLineWarning,
  BillMessageAuthorRole,
  BillMessageKind,
  BillRevisionChange,
  BillStatus,
  ComedianBillMessageView,
} from '@repo/types';

// Reads shared by the comedian and owner bill views (Step 7). A revision is a new bill row, so the
// thread, earlier payments and "what changed" follow the whole chain (root_bill_id). Callers must
// first establish that the bill is the caller's own (findPartyBill); every helper here trusts that.
// All helpers log and return null when a query fails.

/** Statuses in which a fee can still be changed, so a warning on it still matters. */
export const UNSETTLED: BillStatus[] = ['sent', 'review_requested', 'submitted', 'rejected'];

export const OWNER_CANCEL_CATEGORIES: BillLineOwnerCancelCategory[] = [
  'paid_earlier',
  'negotiated',
  'no_show_waived',
  'show_not_held',
  'price_error',
  'other',
];

function logged(where: string, error: { message?: string }): null {
  console.error(`[bill-reads] ${where}:`, error.message);
  return null;
}

/**
 * The caller's own bill by id. The id of a replaced bill (an old notice or an old screen) leads to
 * the revision that replaced it. `bill` is null when there is nothing the caller may see.
 */
export async function findPartyBill<T extends { id: string; status: BillStatus; root_bill_id: string | null }>(
  db: SupabaseClient,
  columns: string,
  party: 'comedian_id' | 'venue_owner_id',
  userId: string,
  id: string,
  visible: BillStatus[],
): Promise<{ bill: T | null } | null> {
  const first = await db
    .from('bills')
    .select(columns)
    .eq('id', id)
    .eq(party, userId)
    .in('status', [...visible, 'superseded'])
    .maybeSingle();
  if (first.error) return logged('bill', first.error);
  const bill = first.data as unknown as T | null;
  if (!bill || bill.status !== 'superseded') return { bill };
  const latest = await db
    .from('bills')
    .select(columns)
    .eq('root_bill_id', bill.root_bill_id ?? bill.id)
    .eq(party, userId)
    .in('status', visible)
    .order('revision', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest.error) return logged('latest revision', latest.error);
  return { bill: latest.data as unknown as T | null };
}

/** Bill number of the first bill of each chain, for the "Revision N of B-…" label. */
export async function originalNumbers(
  db: SupabaseClient,
  bills: { revision: number; root_bill_id: string | null }[],
): Promise<Map<string, string> | null> {
  const roots = [...new Set(bills.filter((b) => b.revision > 1 && b.root_bill_id).map((b) => b.root_bill_id as string))];
  const map = new Map<string, string>();
  if (roots.length === 0) return map;
  const { data, error } = await db.from('bills').select('id, bill_number').in('id', roots);
  if (error) return logged('original numbers', error);
  for (const r of data ?? []) map.set(r.id as string, r.bill_number as string);
  return map;
}

/** Of these spot requests, the ones whose spot or show no longer stands (same test as 034b). */
export async function unbillableRequests(db: SupabaseClient, requestIds: string[]): Promise<Set<string> | null> {
  const ids = [...new Set(requestIds)];
  const out = new Set(ids);
  if (ids.length === 0) return out;
  const { data, error } = await db
    .from('spot_requests')
    .select('id, status, spots(is_cancelled, venue_shows(is_cancelled))')
    .in('id', ids);
  if (error) return logged('requests', error);
  type Row = { id: string; status: string; spots: { is_cancelled: boolean; venue_shows: { is_cancelled: boolean } | null } | null };
  for (const r of (data ?? []) as unknown as Row[]) {
    if (r.status === 'accepted' && r.spots && !r.spots.is_cancelled && r.spots.venue_shows && !r.spots.venue_shows.is_cancelled) {
      out.delete(r.id);
    }
  }
  return out;
}

/** A warning per flagged line, only on bills that are still unsettled. */
export async function lineWarnings(
  db: SupabaseClient,
  lines: { id: string; bill_id: string; request_id: string; source_changed_at: string | null }[],
  unsettledBillIds: Set<string>,
): Promise<Map<string, BillLineWarning> | null> {
  const flagged = lines.filter((l) => l.source_changed_at && unsettledBillIds.has(l.bill_id));
  const gone = await unbillableRequests(db, flagged.map((l) => l.request_id));
  if (!gone) return null;
  return new Map(flagged.map((l) => [l.id, gone.has(l.request_id) ? 'cancelled' : 'changed']));
}

export async function chainThread(db: SupabaseClient, rootId: string): Promise<ComedianBillMessageView[] | null> {
  const { data, error } = await db
    .from('bill_messages')
    .select('id, author_role, kind, body, body_purged_at, revision, created_at')
    .eq('root_bill_id', rootId)
    .order('created_at', { ascending: true });
  if (error) return logged('messages', error);
  return (data ?? []).map((m) => ({
    id: m.id as string,
    author_role: m.author_role as BillMessageAuthorRole,
    kind: m.kind as BillMessageKind,
    body: m.body_purged_at ? 'This message was removed after the retention period.' : (m.body as string),
    revision: m.revision as number,
    created_at: m.created_at as string,
  }));
}

type ChainRow = { id: string; revision: number; amount_due_paise: number };

/** Every row of the chain up to this revision, oldest first. */
export async function chainBills(db: SupabaseClient, rootId: string, upTo: number): Promise<ChainRow[] | null> {
  const { data, error } = await db
    .from('bills')
    .select('id, revision, amount_due_paise')
    .eq('root_bill_id', rootId)
    .lte('revision', upTo)
    .order('revision', { ascending: true });
  if (error) return logged('chain', error);
  return (data ?? []) as ChainRow[];
}

/**
 * What each revision removed or added back, newest first. Taken from the audit rows written by the
 * revision itself: line categories are rewritten when a bill is revised again, the audit is not.
 */
export async function revisionChanges(db: SupabaseClient, chain: ChainRow[]): Promise<BillRevisionChange[] | null> {
  const revised = chain.filter((c) => c.revision > 1);
  if (revised.length === 0) return [];
  const events = await db
    .from('billing_events')
    .select('action, bill_id, line_id, reason')
    .in('bill_id', revised.map((c) => c.id))
    .in('action', ['line_cancelled', 'line_released_by_system', 'line_restored']);
  if (events.error) return logged('revision events', events.error);
  const lineIds = (events.data ?? []).map((e) => e.line_id as string);
  const lines = lineIds.length
    ? await db.from('bill_lines').select('id, show_date, start_time, end_time, spot_type, label, amount_paise').in('id', lineIds)
    : { data: [], error: null };
  if (lines.error) return logged('revision lines', lines.error);
  const byId = new Map((lines.data ?? []).map((l) => [l.id as string, l]));

  return [...revised].reverse().map((c) => {
    const removed: BillRevisionChange['removed'] = [];
    const added_back: BillRevisionChange['added_back'] = [];
    for (const e of (events.data ?? []).filter((x) => x.bill_id === c.id)) {
      const l = byId.get(e.line_id as string);
      if (!l) continue;
      const line = {
        id: l.id as string,
        show_date: l.show_date as string,
        start_time: l.start_time as string,
        end_time: l.end_time as string,
        spot_type: l.spot_type as string,
        label: l.label as string,
        amount_paise: l.amount_paise as number,
      };
      if (e.action === 'line_restored') {
        added_back.push(line);
      } else if (e.action === 'line_released_by_system') {
        removed.push({ ...line, category: 'source_cancelled', note: null });
      } else {
        // The audit reason is "category" or "category: note".
        const [category, ...rest] = String(e.reason ?? 'other').split(': ');
        removed.push({ ...line, category: category as BillLineOwnerCancelCategory, note: rest.join(': ') || null });
      }
    }
    const byShow = (a: { show_date: string; start_time: string }, b: { show_date: string; start_time: string }) =>
      a.show_date.localeCompare(b.show_date) || a.start_time.localeCompare(b.start_time);
    return {
      revision: c.revision,
      previous_amount_paise: chain.find((p) => p.revision === c.revision - 1)?.amount_due_paise ?? null,
      amount_paise: c.amount_due_paise,
      removed: removed.sort(byShow),
      added_back: added_back.sort(byShow),
    };
  });
}

/** Which of these bills are escalated under the one rule of migration 035. */
export async function escalatedAmong(db: SupabaseClient, billIds: string[]): Promise<Set<string> | null> {
  if (billIds.length === 0) return new Set();
  const { data, error } = await db.rpc('billing_escalated_bills').in('bill_id', billIds);
  if (error) return logged('escalated', error);
  return new Set(((data ?? []) as { bill_id: string }[]).map((r) => r.bill_id));
}

export async function billingCaps(db: SupabaseClient) {
  const { data, error } = await db.from('billing_settings').select('review_rounds_max, reject_max, max_revisions_per_bill').single();
  if (error) return logged('settings', error);
  return data as { review_rounds_max: number; reject_max: number; max_revisions_per_bill: number };
}
