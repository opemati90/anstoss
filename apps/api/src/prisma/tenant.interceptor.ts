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
 * and `clubId` from route params or request headers. Routes addressed by a
 * team only (`/teams/:teamId/...`) take the club from that team: the app
 * never sends a club header, so without this every write on such a route
 * (polls, line-ups, duties, injuries...) failed the tenant check.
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
    const teamId: string | undefined = request.params?.teamId

    if (!userId || (!explicitClubId && !teamId)) {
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
      this.clubIdForTeam(teamId as string)
        .then(run)
        .catch((err) => subscriber.error(err))
    })
  }

  private async clubIdForTeam(teamId: string): Promise<string | undefined> {
    if (!this.prisma || typeof teamId !== 'string' || teamId.length === 0 || teamId.length > 64) {
      return undefined
    }
    const team = await this.prisma.team.findUnique({ where: { id: teamId }, select: { clubId: true } })
    return team?.clubId ?? undefined
  }
}
