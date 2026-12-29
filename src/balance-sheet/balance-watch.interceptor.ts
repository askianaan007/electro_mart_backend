import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import type { Request } from 'express';
import { tap } from 'rxjs';
import { BalanceWatchService } from './balance-watch.service';

const SAVING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// Signing in, tokens and password resets never touch the books.
const SKIP = /^\/auth(\/|$)/;
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

/**
 * Keeps the response from waiting: on Vercel the check runs after the
 * response is sent (the platform's waitUntil, the same lookup as
 * @vercel/functions); elsewhere the promise simply runs on.
 */
function afterResponse(work: Promise<unknown>) {
  const holder = (globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT] as
    | { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined }
    | undefined;
  holder?.get?.()?.waitUntil?.(work);
}

/**
 * After every successful saving request by an admin or a representative,
 * asks the balance tracker to check the books again. Dealer requests are
 * left out: nothing a dealer saves reaches the balance sheet until an admin
 * approves it.
 */
@Injectable()
export class BalanceWatchInterceptor implements NestInterceptor {
  constructor(private watch: BalanceWatchService) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== 'http') return next.handle();
    const req = context
      .switchToHttp()
      .getRequest<Request & { user?: { role?: Role } }>();
    if (!SAVING.has(req.method)) return next.handle();
    return next.handle().pipe(
      tap({
        next: () => {
          const role = req.user?.role;
          if (role !== Role.ADMIN && role !== Role.REPRESENTATIVE) return;
          const route =
            (req.route as { path?: string } | undefined)?.path ?? req.path;
          if (SKIP.test(route)) return;
          const who = role === Role.ADMIN ? 'admin' : 'representative';
          afterResponse(this.watch.request(`${req.method} ${route} (${who})`));
        },
      }),
    );
  }
}
