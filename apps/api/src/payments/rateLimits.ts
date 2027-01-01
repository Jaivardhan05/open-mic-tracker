import { MemoryStore, rateLimit } from 'express-rate-limit';
import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';
import { supabaseAdmin } from '../lib/supabase.js';

// Request limits. Most are counted in memory, which is per running copy of the API and resets when
// it restarts: enough to blunt a burst. The ones that stop guessing or costly work are counted in
// the database (migration 043), so they hold across copies. The caps in SQL stay the backstop.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const TOO_MANY = 'Too many requests. Please wait a little and try again.';

const userKey = (req: Request) => (req as Request & { userId?: string }).userId ?? 'anonymous';

/** Counts in the database; if that fails (or 043 is not applied), counts in memory instead. */
class SharedStore implements Store {
  localKeys = false;
  private windowMs = HOUR;
  private readonly memory = new MemoryStore();

  constructor(private readonly name: string) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.memory.init(options);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const { data, error } = await supabaseAdmin.rpc('rate_limit_hit', {
      p_key: `${this.name}:${key}`,
      p_window_seconds: Math.round(this.windowMs / 1000),
    });
    const hit = data as { hits?: number; reset_at?: string } | null;
    if (error || typeof hit?.hits !== 'number' || !hit.reset_at) {
      console.error('[limits] counting in memory:', error?.message ?? 'unexpected answer');
      return this.memory.increment(key);
    }
    return { totalHits: hit.hits, resetTime: new Date(hit.reset_at) };
  }

  // Only skipFailedRequests needs this, and no shared limit uses it.
  async decrement(key: string): Promise<void> {
    await this.memory.decrement(key);
  }

  async resetKey(key: string): Promise<void> {
    await this.memory.resetKey(key);
  }
}

interface LimitOptions {
  /** Count in the database under this name. */
  shared?: string;
  onlySuccess?: boolean;
  /** What the client sees in `error`; the billing screens expect the bare code. */
  message?: string;
}

function limiter(windowMs: number, limit: number, { shared, onlySuccess = false, message = 'rate_limited' }: LimitOptions = {}): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: userKey,
    skipFailedRequests: onlySuccess,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...(shared ? { store: new SharedStore(shared) } : {}),
    handler: (_req, res) => {
      res.status(429).json({ error: message, code: 'rate_limited' });
    },
  });
}

/** An hourly per-user limit that holds across copies of the API. */
export const hourlyLimit = (name: string, limit: number, message?: string) => limiter(HOUR, limit, { shared: name, message });

/** Every signed-in request, per user. Normal use is a few dozen a minute. */
export const memberLimit = limiter(MINUTE, 300, { message: TOO_MANY });

/** Owner lookups of comedians by email address, so the list cannot be used to test addresses in bulk. */
export const reservedLimit = hourlyLimit('reserved', 120, 'Too many searches. Please try again in an hour.');

/**
 * Every request, per network address: a backstop against a flood sent straight to the API. Once
 * hosted, everyone using the site arrives here from the site's own servers, so this must stay far
 * above normal traffic; the per-visitor limit is a firewall rule on the site.
 */
export const addressLimit = rateLimit({
  windowMs: MINUTE,
  limit: 1500,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  handler: (_req, res) => {
    res.status(429).json({ error: TOO_MANY, code: 'rate_limited' });
  },
});

export function createBillingLimits() {
  const reads = limiter(MINUTE, 120);
  const writes = limiter(MINUTE, 60);
  return {
    reads,
    /** Reads (GET) 120 a minute, everything else 60 a minute. */
    byMethod: ((req, res, next) => (req.method === 'GET' ? reads : writes)(req, res, next)) as RequestHandler,
    /** Payment submissions: 20 tries an hour, of which 5 may succeed. */
    submit: [hourlyLimit('submit', 20), limiter(HOUR, 5, { onlySuccess: true })] as RequestHandler[],
  };
}

export type BillingLimits = ReturnType<typeof createBillingLimits>;
