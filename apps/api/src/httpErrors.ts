import type { NextFunction, Request, Response } from 'express';

// What a client sees when something fails. Database wording goes to the log, never to the client.

interface DbError {
  code?: string;
  message: string;
}

const GENERIC = 'Something went wrong. Please try again.';

/** Messages written for users in our own SQL (RAISE EXCEPTION), as opposed to Postgres's own. */
function isOwnMessage(error: DbError): boolean {
  if (error.code === 'P0001') return true;
  return error.code === '42501' && !/permission denied|row-level security/i.test(error.message);
}

/** Answers a failed database call. */
export function sendDbError(res: Response, error: DbError): void {
  if (isOwnMessage(error)) {
    res.status(error.code === '42501' ? 403 : 409).json({ error: error.message });
    return;
  }
  // Class 22 = a value of the wrong shape, 23514 = a CHECK: the request was wrong, not the server.
  if (/^22/.test(error.code ?? '') || error.code === '23514') {
    res.status(400).json({ error: 'Invalid request' });
    return;
  }
  console.error(`[api] ${res.req.method} ${res.req.route?.path ?? res.req.path}:`, error.code, error.message);
  res.status(500).json({ error: GENERIC });
}

/** Any /api address with no route. */
export function unknownRoute(_req: Request, res: Response): void {
  res.status(404).json({ error: 'Not found' });
}

/** The last stop for everything passed to next(err) or thrown by a middleware. */
export function handleError(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(err);
  const e = err as { status?: number; type?: string; message?: string };
  if (e.type === 'entity.parse.failed') return void res.status(400).json({ error: 'The request body is not valid JSON' });
  if (e.type === 'entity.too.large') return void res.status(413).json({ error: 'The request is too large' });
  if (e.status && e.status >= 400 && e.status < 500) return void res.status(e.status).json({ error: 'Invalid request' });
  console.error(`[api] ${req.method} ${req.path}:`, e.message);
  res.status(500).json({ error: GENERIC });
}
