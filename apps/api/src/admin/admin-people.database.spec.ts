import { randomUUID } from 'node:crypto'
import { Prisma, PrismaClient } from '@prisma/client'
import { AdminPeopleService } from './admin-people.service'
import { ClubsService } from '../clubs/clubs.service'
import { JoinRequestsService } from '../clubs/join-requests.service'
import { createTenantMiddleware } from '../prisma/tenant.middleware'
import { tenantContext } from '../prisma/tenant.context'
import type { PlatformAdminActor } from './platform-admin.types'

const url = process.env.BILLING_TEST_DATABASE_URL
if (url) {
  const parsed = new URL(url)
  if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/anstoss_billing_test' || parsed.search) {
    throw new Error('Admin people tests require the dedicated localhost anstoss_billing_test database')
  }
}

const actor: PlatformAdminActor = { id: null, email: 'ops@anstoss.io', name: 'Ops', authMethod: 'session' }

;(url ? describe : describe.skip)('platform admin people actions (real PostgreSQL)', () => {
  let db: PrismaClient
  let service: AdminPeopleService
  let p: string
  let clubId: string
  let teamId: string
  let ids: Record<'owner' | 'admin1' | 'admin2' | 'coach' | 'player' | 'applicant' | 'newbie' | 'free', string>
  const events = { emit: jest.fn() }
  const push = { sendToUserLocalized: jest.fn().mockResolvedValue(undefined) }
  const entitlements = { assertCanActivatePlayer: jest.fn().mockResolvedValue(undefined) }
  const audit = (type: string) => db.auditLog.findMany({ where: { clubId, type } })

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } })
    db.$use(createTenantMiddleware(() => tenantContext.getStore()?.clubId) as Prisma.Middleware)
    await db.$connect()
    const clubs = new ClubsService(db as never, events as never)
    const joins = new JoinRequestsService(db as never, {} as never, push as never, {} as never, entitlements as never)
    service = new AdminPeopleService(db as never, clubs, joins, entitlements as never, events as never)
  })
  beforeEach(async () => {
    p = `admin-people-${randomUUID()}`
    clubId = `${p}-club`
    teamId = `${p}-team`
    const names = ['owner', 'admin1', 'admin2', 'coach', 'player', 'applicant', 'newbie', 'free'] as const
    ids = Object.fromEntries(names.map((n) => [n, `${p}-${n}`])) as typeof ids
    jest.clearAllMocks()
    for (const n of names) {
      await db.user.create({ data: { id: ids[n], name: `Name ${n}`, email: `${p}-${n}@example.com`, dateOfBirth: new Date('1990-01-01') } })
    }
    await db.club.create({ data: { id: clubId, name: 'Admin people test', slug: clubId } })
    await tenantContext.run({ clubId, userId: ids.owner }, async () => {
      const group = await db.teamGroup.create({ data: { clubId, type: 'SENIOR', displayName: 'Senioren' } as never })
      await db.team.create({ data: { id: teamId, clubId, name: 'Erste', displayName: 'Erste', groupId: group.id } as never })
      await db.membership.createMany({ data: [
        { clubId, userId: ids.owner, role: 'OWNER' },
        { clubId, userId: ids.admin1, role: 'ADMIN' },
        { clubId, userId: ids.coach, role: 'COACH' },
        { clubId, userId: ids.player, role: 'PLAYER' },
      ] })
      await db.teamAccess.create({ data: { clubId, teamId, userId: ids.coach, role: 'HEAD_COACH', phase: 'FULL', status: 'ACTIVE' } })
      await db.teamAccess.create({ data: { clubId, teamId, userId: ids.player, role: 'PLAYER', phase: 'FULL', status: 'ACTIVE' } })
      await db.teamMember.create({ data: { teamId, userId: ids.player } })
    })
  })
  afterEach(async () => {
    await db.club.deleteMany({ where: { id: clubId } })
    await db.user.deleteMany({ where: { id: { in: Object.values(ids) } } })
  })
  afterAll(async () => { await db?.$disconnect() })

  it('shows each club with its setup state and the people under it', async () => {
    const overview = await service.clubOverview({ search: clubId, limit: 10, offset: 0 })
    expect(overview.rows).toHaveLength(1)
    expect(overview.rows[0]).toMatchObject({
      id: clubId,
      owner: { id: ids.owner },
      counts: { players: 1, coaches: 1, admins: 2, teams: 1, pendingRequests: 0, inviteLinks: 0 },
      setup: { hasTeam: true, everyTeamHasCoach: true, hasPlayers: true, hasInviteLink: false },
    })
    const people = await service.clubPeople(clubId)
    expect(people.members.map((m) => m.role)).toEqual(['OWNER', 'ADMIN', 'COACH', 'PLAYER'])
    expect(people.members.find((m) => m.userId === ids.coach)?.teams).toEqual([{ teamId, teamName: 'Erste', role: 'HEAD_COACH' }])
    expect(people.teams).toEqual([{ id: teamId, displayName: 'Erste' }])
  })

  it('upgrades a player to coach and writes who did it', async () => {
    await expect(service.changeMemberRole(clubId, ids.player, { role: 'COACH' }, actor)).resolves.toMatchObject({ changed: true, role: 'COACH' })
    expect((await db.membership.findUnique({ where: { userId_clubId: { userId: ids.player, clubId } } }))?.role).toBe('COACH')
    const entries = await audit('platform_admin.member_role_changed')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actorType: 'admin', actorLabel: 'ops@anstoss.io' })
    expect(events.emit).toHaveBeenCalledWith('realtime.access.changed', { userId: ids.player })
  })

  it('never changes or removes the owner', async () => {
    await expect(service.changeMemberRole(clubId, ids.owner, { role: 'PLAYER' }, actor)).rejects.toThrow('owner')
    await expect(service.removeMember(clubId, ids.owner, actor)).rejects.toThrow('owner')
    expect((await db.membership.findUnique({ where: { userId_clubId: { userId: ids.owner, clubId } } }))?.role).toBe('OWNER')
  })

  it('keeps the three-administrator limit', async () => {
    await db.membership.create({ data: { clubId, userId: ids.admin2, role: 'PLAYER' } })
    await service.changeMemberRole(clubId, ids.admin2, { role: 'ADMIN' }, actor)
    await expect(service.changeMemberRole(clubId, ids.player, { role: 'ADMIN' }, actor)).rejects.toMatchObject({
      response: { code: 'CLUB_ADMIN_LIMIT_REACHED' },
    })
  })

  it('will not make a coach a player while they still coach a team', async () => {
    await expect(service.changeMemberRole(clubId, ids.coach, { role: 'PLAYER' }, actor)).rejects.toThrow('coaching teams')
    expect((await db.membership.findUnique({ where: { userId_clubId: { userId: ids.coach, clubId } } }))?.role).toBe('COACH')
  })

  it('removes a player with the same cleanup as the app, and audits it', async () => {
    await expect(service.removeMember(clubId, ids.player, actor)).resolves.toEqual({ removed: true })
    expect(await db.membership.count({ where: { clubId, userId: ids.player } })).toBe(0)
    expect(await db.teamAccess.count({ where: { clubId, userId: ids.player } })).toBe(0)
    expect(await db.teamMember.count({ where: { teamId, userId: ids.player } })).toBe(0)
    expect(await db.user.count({ where: { id: ids.player } })).toBe(1) // the account stays
    expect(await audit('platform_admin.member_removed')).toHaveLength(1)
    await expect(service.removeMember(clubId, ids.player, actor)).rejects.toThrow('not in this club')
  })

  it('adds an existing account to a club and a team', async () => {
    await expect(service.addMember(clubId, { email: `${p}-newbie@EXAMPLE.com`.toLowerCase(), role: 'PLAYER', teamId }, actor)).resolves.toMatchObject({ role: 'PLAYER' })
    expect((await db.membership.findUnique({ where: { userId_clubId: { userId: ids.newbie, clubId } } }))?.role).toBe('PLAYER')
    expect(await db.teamAccess.count({ where: { clubId, teamId, userId: ids.newbie, role: 'PLAYER', status: 'ACTIVE' } })).toBe(1)
    expect(await db.teamMember.count({ where: { teamId, userId: ids.newbie } })).toBe(1)
    expect(entitlements.assertCanActivatePlayer).toHaveBeenCalled()
    expect(await audit('platform_admin.member_added')).toHaveLength(1)
  })

  it('answers cleanly when the account does not exist or is already a member', async () => {
    await expect(service.addMember(clubId, { email: 'nobody@example.com', role: 'PLAYER' }, actor)).rejects.toMatchObject({ response: { code: 'NO_ACCOUNT' } })
    await expect(service.addMember(clubId, { email: `${p}-player@example.com`, role: 'PLAYER' }, actor)).rejects.toMatchObject({ response: { code: 'ALREADY_MEMBER' } })
    await expect(service.addMember(clubId, { email: `${p}-newbie@example.com`, role: 'PLAYER', teamId: 'someone-elses-team' }, actor)).rejects.toThrow('team')
    expect(await db.membership.count({ where: { clubId, userId: ids.newbie } })).toBe(0)
  })

  it('sends someone with a waiting request to the approve list instead of adding them', async () => {
    await tenantContext.run({ clubId, userId: ids.newbie }, () =>
      db.joinRequest.create({ data: { clubId, userId: ids.newbie, role: 'PLAYER', teamId, status: 'PENDING' } }),
    )
    await expect(service.addMember(clubId, { email: `${p}-newbie@example.com`, role: 'PLAYER' }, actor)).rejects.toMatchObject({ response: { code: 'HAS_PENDING_REQUEST' } })
    expect(await db.membership.count({ where: { clubId, userId: ids.newbie } })).toBe(0)
    await db.joinRequest.deleteMany({ where: { clubId, userId: ids.newbie } })
  })

  it('does not add someone under 16 or without a birth date by email', async () => {
    await db.user.update({ where: { id: ids.newbie }, data: { dateOfBirth: new Date(Date.now() - 14 * 365.25 * 86400000) } })
    await expect(service.addMember(clubId, { email: `${p}-newbie@example.com`, role: 'PLAYER', teamId }, actor)).rejects.toMatchObject({ response: { code: 'NEEDS_CONSENT_FLOW' } })
    await db.user.update({ where: { id: ids.newbie }, data: { dateOfBirth: null } })
    await expect(service.addMember(clubId, { email: `${p}-newbie@example.com`, role: 'COACH' }, actor)).rejects.toMatchObject({ response: { code: 'NEEDS_CONSENT_FLOW' } })
    expect(await db.membership.count({ where: { clubId, userId: ids.newbie } })).toBe(0)
    await db.user.update({ where: { id: ids.newbie }, data: { dateOfBirth: new Date('1990-01-01') } })
  })

  it('does not add a player when the seat limit says no', async () => {
    entitlements.assertCanActivatePlayer.mockRejectedValueOnce(new Error('seat limit'))
    await expect(service.addMember(clubId, { email: `${p}-newbie@example.com`, role: 'PLAYER' }, actor)).rejects.toThrow('seat limit')
    expect(await db.membership.count({ where: { clubId, userId: ids.newbie } })).toBe(0)
  })

  async function request() {
    return tenantContext.run({ clubId, userId: ids.applicant }, () =>
      db.joinRequest.create({ data: { clubId, userId: ids.applicant, role: 'PLAYER', teamId, status: 'PENDING' } }),
    )
  }

  it('approves a join request as the platform and records it', async () => {
    const req = await request()
    expect((await service.clubPeople(clubId)).pendingRequests).toHaveLength(1)
    await expect(service.decideJoinRequest(clubId, req.id, { decision: 'APPROVE', revision: req.revision }, actor)).resolves.toMatchObject({ ok: true, status: 'APPROVED' })
    expect((await db.membership.findUnique({ where: { userId_clubId: { userId: ids.applicant, clubId } } }))?.role).toBe('PLAYER')
    expect(await db.teamAccess.count({ where: { clubId, teamId, userId: ids.applicant, status: 'ACTIVE' } })).toBe(1)
    const entry = (await audit('join_request.approved'))[0]
    expect(entry).toMatchObject({ actorType: 'admin', actorId: null, actorLabel: 'ops@anstoss.io' })
    expect((await db.joinRequest.findUnique({ where: { id: req.id } }))?.reviewedBy).toBeNull()
    expect(push.sendToUserLocalized).toHaveBeenCalledWith(ids.applicant, 'JOIN_APPROVED', expect.anything(), expect.anything(), expect.anything())
  })

  it('declines a request, and refuses a stale one', async () => {
    const req = await request()
    await expect(service.decideJoinRequest(clubId, req.id, { decision: 'APPROVE', revision: req.revision + 5 }, actor)).rejects.toThrow('already reviewed')
    await expect(service.decideJoinRequest(clubId, req.id, { decision: 'REJECT', revision: req.revision, reason: 'not now' }, actor)).resolves.toMatchObject({ status: 'REJECTED' })
    expect(await db.membership.count({ where: { clubId, userId: ids.applicant } })).toBe(0)
    expect((await audit('join_request.rejected'))[0]).toMatchObject({ actorType: 'admin', actorLabel: 'ops@anstoss.io' })
  })

  it('cannot touch another club through this club id', async () => {
    const otherClub = `${p}-other`
    await db.club.create({ data: { id: otherClub, name: 'Other', slug: otherClub } })
    try {
      await tenantContext.run({ clubId: otherClub, userId: ids.free }, () => db.membership.create({ data: { clubId: otherClub, userId: ids.free, role: 'PLAYER' } }))
      await expect(service.removeMember(clubId, ids.free, actor)).rejects.toThrow('not in this club')
      await expect(service.changeMemberRole(clubId, ids.free, { role: 'COACH' }, actor)).rejects.toThrow('not in this club')
      expect(await db.membership.count({ where: { clubId: otherClub, userId: ids.free } })).toBe(1)
    } finally {
      await db.club.deleteMany({ where: { id: otherClub } })
    }
  })
})
