import { randomUUID } from 'node:crypto'
import { Prisma, PrismaClient } from '@prisma/client'
import { TeamsService } from './teams.service'
import { createTenantMiddleware } from '../prisma/tenant.middleware'
import { tenantContext } from '../prisma/tenant.context'

const url = process.env.BILLING_TEST_DATABASE_URL
if (url) {
  const parsed = new URL(url)
  if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/anstoss_billing_test' || parsed.search) {
    throw new Error('Coach slot tests require the dedicated localhost anstoss_billing_test database')
  }
}

;(url ? describe : describe.skip)('setTeamCoachSlot (real PostgreSQL)', () => {
  let db: PrismaClient
  let teams: TeamsService
  let clubId: string
  let teamId: string
  let owner: string
  let admin: string
  let c1: string
  let c2: string
  let c3: string
  let player: string
  let userIds: string[]
  const events = { emit: jest.fn() }

  const run = <T>(fn: () => Promise<T>, actor = owner) => tenantContext.run({ clubId, userId: actor }, fn)
  const live = (role: string) =>
    db.teamAccess.findMany({ where: { teamId, role: role as never, status: 'ACTIVE' }, select: { userId: true } })

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } })
    db.$use(createTenantMiddleware(() => tenantContext.getStore()?.clubId) as Prisma.Middleware)
    await db.$connect()
    teams = new TeamsService(db as never, events as never)
  })
  beforeEach(async () => {
    const prefix = `coach-slot-${randomUUID()}`
    clubId = `${prefix}-club`
    teamId = `${prefix}-team`
    ;[owner, admin, c1, c2, c3, player] = ['owner', 'admin', 'c1', 'c2', 'c3', 'player'].map((n) => `${prefix}-${n}`)
    userIds = [owner, admin, c1, c2, c3, player]
    events.emit.mockClear()
    await db.user.createMany({ data: userIds.map((id) => ({ id, name: id })) })
    await db.club.create({ data: { id: clubId, name: 'Coach slot test', slug: clubId } })
    await db.membership.createMany({
      data: [
        { clubId, userId: owner, role: 'OWNER' },
        { clubId, userId: admin, role: 'ADMIN' },
        { clubId, userId: c1, role: 'COACH' },
        { clubId, userId: c2, role: 'COACH' },
        { clubId, userId: c3, role: 'COACH' },
        { clubId, userId: player, role: 'PLAYER' },
      ],
    })
    // Prisma queries are lazy: await inside the context, not after it.
    await tenantContext.run({ clubId, userId: owner }, async () => {
      const group = await db.teamGroup.create({
        data: { clubId, type: 'SENIOR', displayName: 'Senioren' } as never,
      })
      await db.team.create({
        data: { id: teamId, clubId, name: 'Erste', displayName: 'Erste', groupId: group.id } as never,
      })
    })
  })
  afterEach(async () => {
    await db.club.deleteMany({ where: { id: clubId } })
    await db.user.deleteMany({ where: { id: { in: userIds } } })
  })
  afterAll(async () => { await db?.$disconnect() })

  it('two admins adding different assistants at the same time keep both', async () => {
    const results = await Promise.allSettled([
      run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: 'ASSISTANT_COACH' })),
      run(() => teams.setTeamCoachSlot(clubId, teamId, admin, c2, { slot: 'ASSISTANT_COACH' }), admin),
      run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c3, { slot: 'ASSISTANT_COACH' })),
    ])
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true)
    expect((await live('ASSISTANT_COACH')).map((a) => a.userId).sort()).toEqual([c1, c2, c3].sort())
  })

  it('removing one coach leaves the head and the other assistants alone', async () => {
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: 'HEAD_COACH' }))
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c2, { slot: 'ASSISTANT_COACH' }))
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c3, { slot: 'ASSISTANT_COACH' }))
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c2, { slot: null }))
    expect((await live('HEAD_COACH')).map((a) => a.userId)).toEqual([c1])
    expect((await live('ASSISTANT_COACH')).map((a) => a.userId)).toEqual([c3])
  })

  it('a new head replaces the old head and leaves the assistants', async () => {
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: 'HEAD_COACH' }))
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c2, { slot: 'ASSISTANT_COACH' }))
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c3, { slot: 'HEAD_COACH' }))
    expect((await live('HEAD_COACH')).map((a) => a.userId)).toEqual([c3])
    expect((await live('ASSISTANT_COACH')).map((a) => a.userId)).toEqual([c2])
    expect(events.emit).toHaveBeenCalledWith('realtime.access.changed', { userId: c1 })
  })

  it('moves a head to assistant without leaving them in both places', async () => {
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: 'HEAD_COACH' }))
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: 'ASSISTANT_COACH' }))
    expect(await live('HEAD_COACH')).toEqual([])
    expect((await live('ASSISTANT_COACH')).map((a) => a.userId)).toEqual([c1])
  })

  it('refuses a player, a coach of another club, and non-admins', async () => {
    await expect(run(() => teams.setTeamCoachSlot(clubId, teamId, owner, player, { slot: 'ASSISTANT_COACH' }))).rejects.toThrow()
    await expect(run(() => teams.setTeamCoachSlot(clubId, teamId, owner, `${clubId}-stranger`, { slot: 'ASSISTANT_COACH' }))).rejects.toThrow()
    await expect(run(() => teams.setTeamCoachSlot(clubId, teamId, c1, c2, { slot: 'ASSISTANT_COACH' }), c1)).rejects.toThrow()
    expect(await live('ASSISTANT_COACH')).toEqual([])
  })

  it('removal still works after the person stopped being staff', async () => {
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: 'ASSISTANT_COACH' }))
    await db.membership.update({ where: { userId_clubId: { userId: c1, clubId } }, data: { role: 'PLAYER' } })
    await run(() => teams.setTeamCoachSlot(clubId, teamId, owner, c1, { slot: null }))
    expect(await live('ASSISTANT_COACH')).toEqual([])
  })

  it('the old replace-all route still works for the team screen', async () => {
    await run(() => teams.updateTeamCoachAssignments(clubId, teamId, owner, { headCoachUserId: c1, assistantCoachUserIds: [c2, c3] }))
    expect((await live('HEAD_COACH')).map((a) => a.userId)).toEqual([c1])
    expect((await live('ASSISTANT_COACH')).map((a) => a.userId).sort()).toEqual([c2, c3].sort())
  })
})
