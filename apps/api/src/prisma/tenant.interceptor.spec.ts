import { lastValueFrom, Observable } from 'rxjs'
import { TenantInterceptor } from './tenant.interceptor'
import { tenantContext } from './tenant.context'

function ctx(request: Record<string, unknown>) {
  return { switchToHttp: () => ({ getRequest: () => request }) } as never
}

/** A handler that reports the club the downstream code sees. */
const handler = {
  handle: () => new Observable<string | undefined>((sub) => {
    sub.next(tenantContext.getStore()?.clubId)
    sub.complete()
  }),
}

describe('TenantInterceptor', () => {
  const prisma = { team: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === 'team-1' ? { clubId: 'club-1' } : null)) } }

  it('takes the club from a team-only route (polls, line-ups, duties)', async () => {
    const interceptor = new TenantInterceptor(prisma as never)
    const seen = await lastValueFrom(interceptor.intercept(ctx({ user: { id: 'u1' }, params: { teamId: 'team-1' } }), handler as never))
    expect(seen).toBe('club-1')
  })

  it('prefers an explicit club from the route', async () => {
    const interceptor = new TenantInterceptor(prisma as never)
    const seen = await lastValueFrom(interceptor.intercept(ctx({ user: { id: 'u1' }, params: { clubId: 'club-9', teamId: 'team-1' } }), handler as never))
    expect(seen).toBe('club-9')
  })

  it('runs without a club for an unknown team or a global route', async () => {
    const interceptor = new TenantInterceptor(prisma as never)
    expect(await lastValueFrom(interceptor.intercept(ctx({ user: { id: 'u1' }, params: { teamId: 'nope' } }), handler as never))).toBeUndefined()
    expect(await lastValueFrom(interceptor.intercept(ctx({ user: { id: 'u1' }, params: {} }), handler as never))).toBeUndefined()
  })
})
