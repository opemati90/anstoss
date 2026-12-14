import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
} from '@nestjs/common'
import { Observable } from 'rxjs'
import { tenantContext } from './tenant.context'
import { PrismaService } from './prisma.service'

/**
 * NestJS interceptor that sets the tenant context for every request.
 *
 * Reads `user.id` from the authenticated request (set by ClerkAuthGuard)
 * and `clubId` from route params or request headers. Routes addressed only by
 * a team, message, poll or fixture (`/teams/:teamId/...`, `/messages/:id`,
 * `/polls/:id`, `/fixtures/:id`) take the club from that record: the app
 * never sends a club header, so without this every write on such a route
 * (polls, line-ups, duties, injuries, editing a message...) failed the
 * tenant check.
 *
 * All downstream Prisma queries run inside this AsyncLocalStorage context,
 * so the tenant middleware can auto-inject clubId. Access checks still decide
 * whether the caller may touch the team; this only scopes the queries.
 */
@Injectable()
export class TenantInterceptor implements NestInterceptor {
  constructor(@Optional() private readonly prisma?: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest()

    const userId: string | undefined = request.user?.id
    const explicitClubId: string | undefined =
      request.params?.clubId || request.headers?.['x-club-id']
    const params = (request.params ?? {}) as Record<string, string | undefined>
    const owner = params.teamId
      ? { kind: 'team' as const, id: params.teamId }
      : params.messageId
        ? { kind: 'message' as const, id: params.messageId }
        : params.pollId
          ? { kind: 'poll' as const, id: params.pollId }
          : params.fixtureId
            ? { kind: 'fixture' as const, id: params.fixtureId }
            : null

    if (!userId || (!explicitClubId && !owner)) {
      // No tenant context needed — global endpoints (e.g., /me, /clubs)
      return next.handle()
    }

    return new Observable((subscriber) => {
      const run = (clubId: string | undefined) => {
        if (!clubId) {
          next.handle().subscribe(subscriber)
          return
        }
        tenantContext.run({ clubId, userId }, () => {
          next.handle().subscribe({
            next: (value) => subscriber.next(value),
            error: (err) => subscriber.error(err),
            complete: () => subscriber.complete(),
          })
        })
      }
      if (explicitClubId) {
        run(explicitClubId)
        return
      }
      this.clubIdFor(owner!)
        .then(run)
        .catch((err) => subscriber.error(err))
    })
  }

  private async clubIdFor(owner: {
    kind: 'team' | 'message' | 'poll' | 'fixture'
    id: string
  }): Promise<string | undefined> {
    const id = owner.id
    if (!this.prisma || typeof id !== 'string' || id.length === 0 || id.length > 64) return undefined
    switch (owner.kind) {
      case 'team':
        return (await this.prisma.team.findUnique({ where: { id }, select: { clubId: true } }))?.clubId ?? undefined
      case 'message':
        return (await this.prisma.message.findUnique({ where: { id }, select: { clubId: true } }))?.clubId ?? undefined
      case 'poll':
        return (
          await this.prisma.poll.findUnique({ where: { id }, select: { message: { select: { clubId: true } } } })
        )?.message?.clubId ?? undefined
      case 'fixture':
        return (
          await this.prisma.importedFixture.findUnique({ where: { id }, select: { clubId: true } })
        )?.clubId ?? undefined
    }
  }
}
