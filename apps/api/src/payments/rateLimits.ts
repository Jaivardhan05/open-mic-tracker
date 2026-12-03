import { rateLimit } from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';

// Per-user limits for the billing routes. Every one runs after requireUser, so the key is the
// signed-in user. The counts are in memory and reset when the API restarts: the database caps
// (one pending submission, the daily submission cap, typed words) are the backstop.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const userKey = (req: Request) => (req as Request & { userId?: string }).userId ?? 'anonymous';

function limiter(windowMs: number, limit: number, onlySuccess = false): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator: userKey,
    skipFailedRequests: onlySuccess,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'rate_limited', code: 'rate_limited' });
    },
  });
}

export function createBillingLimits() {
  const reads = limiter(MINUTE, 120);
  const writes = limiter(MINUTE, 60);
  return {
    reads,
    /** Reads (GET) 120 a minute, everything else 60 a minute. */
    byMethod: ((req, res, next) => (req.method === 'GET' ? reads : writes)(req, res, next)) as RequestHandler,
    /** Payment submissions: 20 tries an hour, of which 5 may succeed. */
    submit: [limiter(HOUR, 20), limiter(HOUR, 5, true)] as RequestHandler[],
  };
}

export type BillingLimits = ReturnType<typeof createBillingLimits>;
