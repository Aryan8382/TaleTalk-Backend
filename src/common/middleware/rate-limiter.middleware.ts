import { Injectable, NestMiddleware, HttpStatus } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

interface RateLimitRecord {
  count: number;
  resetTime: number;
}

/**
 * Lightweight in-memory rate limiter protecting endpoints against brute-force
 * and denial-of-service (DoS) request floods.
 */
@Injectable()
export class RateLimiterMiddleware implements NestMiddleware {
  private static store = new Map<string, RateLimitRecord>();
  private static lastCleanup = Date.now();

  use(req: Request, res: Response, next: NextFunction) {
    // 1. Bypass CORS preflight requests
    if (req.method === 'OPTIONS') {
      return next();
    }

    const path = req.baseUrl || req.originalUrl || req.path || '';

    // 2. Bypass realtime websockets, docs, and static uploads
    if (
      path.startsWith('/socket.io') ||
      path.includes('/socket.io') ||
      path.startsWith('/uploads') ||
      path.includes('/api/docs')
    ) {
      return next();
    }

    // Use Express req.ip (backed by trust proxy) or actual TCP socket remoteAddress
    const ip = req.ip || req.socket.remoteAddress || 'unknown-ip';

    // 3. Secure loopback check: verify actual TCP socket remote address is truly local
    const socketIp = req.socket.remoteAddress || '';
    const isLoopback =
      (ip === '127.0.0.1' ||
        ip === '::1' ||
        ip === '::ffff:127.0.0.1' ||
        ip === 'localhost') &&
      (socketIp === '127.0.0.1' ||
        socketIp === '::1' ||
        socketIp === '::ffff:127.0.0.1');

    if (isLoopback && process.env.NODE_ENV !== 'production') {
      return next();
    }

    const now = Date.now();

    // Clean up expired entries every 3 minutes
    if (now - RateLimiterMiddleware.lastCleanup > 180000) {
      RateLimiterMiddleware.lastCleanup = now;
      for (const [key, record] of RateLimiterMiddleware.store.entries()) {
        if (record.resetTime < now) {
          RateLimiterMiddleware.store.delete(key);
        }
      }
    }

    // 4. Tailor limits: tighter protection for sensitive payment, OTP & Meta OAuth exchange endpoints
    const isSensitive =
      path.includes('/wallet/razorpay/verify') ||
      path.includes('/waba/embedded-signup/complete') ||
      path.includes('/auth/otp/') ||
      path.includes('/webhooks/whatsapp/send-otp');
    const windowMs = 60 * 1000; // 1 minute window
    const maxRequests = isSensitive ? 30 : 1200;

    const key = `${ip}:${isSensitive ? 'sensitive' : 'general'}`;
    const record = RateLimiterMiddleware.store.get(key);

    if (!record || record.resetTime < now) {
      RateLimiterMiddleware.store.set(key, { count: 1, resetTime: now + windowMs });
      return next();
    }

    record.count++;

    if (record.count > maxRequests) {
      const retryAfterSec = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      res.status(HttpStatus.TOO_MANY_REQUESTS).json({
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: 'Too many requests. Please slow down and try again shortly.',
        retryAfter: `${retryAfterSec}s`,
      });
      return;
    }

    next();
  }
}
