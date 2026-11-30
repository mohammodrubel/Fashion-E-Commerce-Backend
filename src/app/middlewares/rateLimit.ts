import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../errors/AppError';

type Options = {
  windowMs: number;
  max: number;
  // What is being limited. Defaults to the caller's address.
  key?: (req: Request) => string;
  // Only count requests for which this returns true.
  when?: (req: Request) => boolean;
};

const MAX_KEYS = 20000;

// Local tooling and tests may switch limits off; production never can.
const disabled = () =>
  process.env.RATE_LIMIT_DISABLED === 'true' && process.env.NODE_ENV !== 'production';

/**
 * Fixed-window limiter held in memory. It protects one server process; several
 * instances would each keep their own counts.
 */
const rateLimit = ({ windowMs, max, key, when }: Options) => {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    if (disabled() || (when && !when(req))) return next();

    const now = Date.now();
    const id = key ? key(req) : (req.ip ?? 'unknown');
    let entry = hits.get(id);

    if (!entry || entry.resetAt <= now) {
      if (hits.size >= MAX_KEYS) {
        hits.forEach((value, k) => value.resetAt <= now && hits.delete(k));
        if (hits.size >= MAX_KEYS) hits.clear();
      }
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(id, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return next(
        new AppError(
          httpStatus.TOO_MANY_REQUESTS,
          'Too many requests. Please wait a little and try again.',
        ),
      );
    }
    next();
  };
};

export const MINUTE = 60 * 1000;

export default rateLimit;
