import { randomUUID } from 'node:crypto'
import { Prisma, PrismaClient } from '@prisma/client'
import { InvitesService } from './invites.service'
import { createTenantMiddleware } from '../prisma/tenant.middleware'
import { tenantContext } from '../prisma/tenant.context'

const url = process.env.BILLING_TEST_DATABASE_URL
if (url) {
  const parsed = new URL(url)
  if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/anstoss_billing_test' || parsed.search) {
    throw new Error('Team code tests require the dedicated localhost anstoss_billing_test database')
  }
}

;(url ? describe : describe.skip)('typed team code join (real PostgreSQL)', () => {
  let db: PrismaClient
  let service: InvitesService
  let p: string
  let clubId: string
  let teamId: string
  const push = { sendToUserLocalized: jest.fn().mockResolvedValue(undefined) }
  const entitlements = { assertCanActivatePlayer: jest.fn().mockResolvedValue(undefined) }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } })
    db.$use(createTenantMiddleware(() => tenantContext.getStore()?.clubId) as Prisma.Middleware)
    await db.$connect()
    service = new InvitesService(db as never, {} as never, {} as never, entitlements as never, push as never)
  })
  beforeEach(async () => {
    p = `team-code-${randomUUID()}`
    clubId = `${p}-club`
    teamId = `${p}-team`
    jest.clearAllMocks()
    await db.club.create({ data: { id: clubId, name: 'Team code test', slug: clubId } })
    await tenantContext.run({ clubId, userId: `${p}-admin` }, async () => {
      const group = await db.teamGroup.create({ data: { clubId, type: 'SENIOR', displayName: 'Senioren' } as never })
      await db.team.create({ data: { id: teamId, clubId, name: 'Erste', displayName: 'Erste', groupId: group.id } as never })
    })
  })
  afterAll(async () => {
    await db.$disconnect()
  })

  async function user(name: string, dob: string | null) {
    const id = `${p}-${name}`
    await db.user.create({ data: { id, name, email: `${id}@example.com`, dateOfBirth: dob ? new Date(dob) : null } })
    return id
  }

  it('puts a 16+ player in the club and on the team straight away', async () => {
    const id = await user('adult', '2000-01-01')
    const result = await service.joinTeamWithCode(id, { id: teamId, clubId })
    expect(result).toEqual({ status: 'ACTIVE', clubId, teamId })
    expect(await db.membership.count({ where: { userId: id, clubId, role: 'PLAYER' } })).toBe(1)
    expect(await db.teamAccess.count({ where: { userId: id, teamId, role: 'PLAYER', status: 'ACTIVE' } })).toBe(1)
    expect(await db.teamMember.count({ where: { userId: id, teamId } })).toBe(1)
  })

  it('leaves a request the admins have not approved on the request path', async () => {
    const pending = await user('pending', '2000-01-01')
    await db.joinRequest.create({ data: { clubId, userId: pending, teamId, role: 'PLAYER', status: 'PENDING' } })
    expect(await service.joinTeamWithCode(pending, { id: teamId, clubId })).toBeNull()
    expect(await db.teamAccess.count({ where: { userId: pending, teamId } })).toBe(0)
    expect((await db.joinRequest.findUnique({ where: { clubId_userId: { clubId, userId: pending } } }))?.status).toBe('PENDING')
  })

  it('does not notify the admins or write again when a full player types the code twice', async () => {
    const id = await user('twice', '2000-01-01')
    await service.joinTeamWithCode(id, { id: teamId, clubId })
    const audits = () => db.auditLog.count({ where: { clubId, type: 'team_code.joined' } })
    expect(await audits()).toBe(1)
    expect(await service.joinTeamWithCode(id, { id: teamId, clubId })).toEqual({ status: 'ACTIVE', clubId, teamId })
    expect(await audits()).toBe(1)
  })

  it('sends removed, trial and staff people back to the request path', async () => {
    const removed = await user('removed', '2000-01-01')
    const trial = await user('trial', '2000-01-01')
    const coach = await user('coach', '2000-01-01')
    await tenantContext.run({ clubId, userId: coach }, async () => {
      await db.membership.createMany({ data: [
        { clubId, userId: removed, role: 'PLAYER' },
        { clubId, userId: trial, role: 'PLAYER' },
        { clubId, userId: coach, role: 'COACH' },
      ] })
      await db.teamAccess.create({ data: { clubId, teamId, userId: removed, role: 'PLAYER', phase: 'FULL', status: 'REVOKED' } })
      await db.teamAccess.create({ data: { clubId, teamId, userId: trial, role: 'PLAYER', phase: 'TRIAL', status: 'ACTIVE' } })
    })
    for (const id of [removed, trial, coach]) {
      expect(await service.joinTeamWithCode(id, { id: teamId, clubId })).toBeNull()
    }
    expect((await db.teamAccess.findFirst({ where: { userId: removed, teamId } }))?.status).toBe('REVOKED')
    expect((await db.teamAccess.findFirst({ where: { userId: trial, teamId } }))?.phase).toBe('TRIAL')
    expect(await db.teamAccess.count({ where: { userId: coach, teamId } })).toBe(0)
  })

  it('does not admit under-16s, people without a birth date, or people the club declined', async () => {
    const kid = await user('kid', new Date(Date.now() - 14 * 365 * 86400000).toISOString().slice(0, 10))
    const noDob = await user('nodob', null)
    const declined = await user('declined', '2000-01-01')
    await db.joinRequest.create({ data: { clubId, userId: declined, teamId, role: 'PLAYER', status: 'REJECTED' } })
    for (const id of [kid, noDob, declined]) {
      expect(await service.joinTeamWithCode(id, { id: teamId, clubId })).toBeNull()
      expect(await db.membership.count({ where: { userId: id, clubId } })).toBe(0)
      expect(await db.teamAccess.count({ where: { userId: id, teamId } })).toBe(0)
    }
  })
})
