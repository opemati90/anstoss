import { ForbiddenException } from '@nestjs/common'
import { ChannelsService } from './channels.service'
import { CHAT_FAKE_SCHEMA, FakePrisma } from '../test-utils/fake-prisma'

/**
 * Preset chats are editable: the people who run them add and remove anyone.
 * These pin the safety rules around that (Codex review, 2026-12-05).
 */
const PEOPLE = {
  owner: { club: 'OWNER', team: 'PLAYER' },
  admin: { club: 'ADMIN', team: 'PLAYER' },
  coach: { club: 'MEMBER', team: 'HEAD_COACH' },
  clubcoach: { club: 'COACH', team: null },
  player: { club: 'MEMBER', team: 'PLAYER' },
} as const

function setup(visibility = 'COACHES_ONLY', kind = 'COACHES') {
  const ids = Object.keys(PEOPLE) as Array<keyof typeof PEOPLE>
  const prisma = new FakePrisma({ ...CHAT_FAKE_SCHEMA, auditLog: {} }, {
    channel: [{ id: 'chat', clubId: 'club', teamId: 'team', kind, visibility, slug: 'coaches', name: 'Coaches', archivedAt: null, description: null, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01') }],
    user: ids.map((id) => ({ id, name: id, dateOfBirth: new Date('1990-01-01'), deletedAt: null })),
    membership: ids.map((userId) => ({ id: userId, userId, clubId: 'club', role: PEOPLE[userId].club, operationalRoles: [] })),
    teamAccess: ids
      .filter((userId) => PEOPLE[userId].team)
      .map((userId) => ({ id: userId, userId, teamId: 'team', clubId: 'club', role: PEOPLE[userId].team, status: 'ACTIVE', loanEndDate: null })),
    channelMember: [],
    message: [],
    freeAgentProfile: [],
    trialInvite: [],
    guardianRelationship: [],
    actingSession: [],
  })
  const teams = {
    assertReadableAccess: jest.fn(async (id: string) => {
      const membership = prisma.rows('membership').find((row) => row.userId === id)
      const rows = prisma.rows('teamAccess').filter((row) => row.userId === id && row.status === 'ACTIVE')
      const clubManager = ['OWNER', 'ADMIN', 'COACH'].includes(String(membership?.role))
      if (!membership || (rows.length === 0 && !clubManager)) throw new ForbiddenException()
      return { membership, activeTeamAccess: rows.map((row) => ({ role: row.role })), team: { clubId: 'club', ageGroup: null } }
    }),
  }
  const events = { emit: jest.fn() }
  return { prisma, service: new ChannelsService(prisma as never, teams as never, events as never) }
}

describe('Editable preset chats', () => {
  it('lets the team coach add a player to the coaches chat', async () => {
    const { service } = setup()
    expect((await service.getChannelAccess('player', 'chat')).canRead).toBe(false)
    await expect(service.addChannelMembers('coach', 'club', 'chat', ['player'])).resolves.toEqual({ added: 1 })
    expect((await service.getChannelAccess('player', 'chat')).canRead).toBe(true)
    expect(await service.listReadersForChannel('chat')).toContain('player')
  })

  it('drops a hand-added player from readers once they leave the team', async () => {
    const { service, prisma } = setup()
    await service.addChannelMembers('coach', 'club', 'chat', ['player'])
    prisma.rows('teamAccess').find((row) => row.userId === 'player')!.status = 'ENDED'
    expect(await service.listReadersForChannel('chat')).not.toContain('player')
    expect((await service.getChannelAccess('player', 'chat')).canRead).toBe(false)
  })

  it('keeps someone an admin removed out until an admin brings them back', async () => {
    const { service } = setup('MEMBERS', 'TEAM')
    await service.removeChannelMember('admin', 'club', 'chat', 'player')
    expect((await service.getChannelAccess('player', 'chat')).canRead).toBe(false)
    await expect(service.addChannelMembers('coach', 'club', 'chat', ['player'])).rejects.toThrow(ForbiddenException)
    await expect(service.addChannelMembers('admin', 'club', 'chat', ['player'])).resolves.toEqual({ added: 1 })
    expect((await service.getChannelAccess('player', 'chat')).canRead).toBe(true)
  })

  it('keeps an admin removal locked when a coach removes the same person again', async () => {
    const { service } = setup('MEMBERS', 'TEAM')
    await service.removeChannelMember('admin', 'club', 'chat', 'player')
    await service.removeChannelMember('coach', 'club', 'chat', 'player')
    await expect(service.addChannelMembers('coach', 'club', 'chat', ['player'])).rejects.toThrow(ForbiddenException)
  })

  it('lets the coach who removed someone add them back', async () => {
    const { service } = setup('MEMBERS', 'TEAM')
    await service.removeChannelMember('coach', 'club', 'chat', 'player')
    await expect(service.addChannelMembers('coach', 'club', 'chat', ['player'])).resolves.toEqual({ added: 1 })
  })

  it('does not let a club coach from another team run this team’s chats', async () => {
    const { service } = setup('MEMBERS', 'TEAM')
    await expect(service.updateChannelDetails('clubcoach', 'club', 'chat', { name: 'Hijacked' })).rejects.toThrow(ForbiddenException)
    await expect(service.closeChannel('clubcoach', 'club', 'chat')).rejects.toThrow(ForbiddenException)
    await expect(service.addChannelMembers('clubcoach', 'club', 'chat', ['player'])).rejects.toThrow(ForbiddenException)
    await expect(service.removeChannelMember('clubcoach', 'club', 'chat', 'player')).rejects.toThrow(ForbiddenException)
  })

  it('lets the team coach rename and delete their team chat; deleted chats are not recreated', async () => {
    const { service, prisma } = setup('MEMBERS', 'TEAM')
    await service.updateChannelDetails('coach', 'club', 'chat', { name: 'Erste Herren' })
    expect(prisma.rows('channel')[0].name).toBe('Erste Herren')
    await service.closeChannel('coach', 'club', 'chat')
    expect(prisma.rows('channel')[0].archivedAt).toBeInstanceOf(Date)
    await service.ensureTeamChannels('club', 'team', null)
    expect(prisma.rows('channel').filter((row) => row.slug === 'coaches')).toHaveLength(1)
  })

  it('leaves transfer-market trialists out of a team chat’s readers, even club members', async () => {
    const { service, prisma } = setup('MEMBERS', 'TEAM')
    prisma.rows('user').push({ id: 'trialist', name: 'trialist', dateOfBirth: new Date('1995-01-01'), deletedAt: null })
    prisma.rows('membership').push({ id: 'trialist', userId: 'trialist', clubId: 'club', role: 'MEMBER', operationalRoles: [] })
    prisma.rows('teamAccess').push({ id: 'trialist', userId: 'trialist', teamId: 'team', clubId: 'club', role: 'PLAYER', phase: 'TRIAL', status: 'ACTIVE', loanEndDate: null })
    prisma.rows('freeAgentProfile').push({ id: 'fa-1', userId: 'trialist' })
    prisma.rows('trialInvite').push({ id: 'ti-1', teamId: 'team', status: 'ACCEPTED', freeAgentProfileId: 'fa-1' })
    const readers = await service.listReadersForChannel('chat')
    expect(readers).toContain('player')
    expect(readers).not.toContain('trialist')
  })

  it('keeps a club member on a join trial among the readers, like the access check', async () => {
    const { service, prisma } = setup('MEMBERS', 'TEAM')
    prisma.rows('user').push({ id: 'joiner', name: 'joiner', dateOfBirth: new Date('1995-01-01'), deletedAt: null })
    prisma.rows('membership').push({ id: 'joiner', userId: 'joiner', clubId: 'club', role: 'MEMBER', operationalRoles: [] })
    prisma.rows('teamAccess').push({ id: 'joiner', userId: 'joiner', teamId: 'team', clubId: 'club', role: 'PLAYER', phase: 'TRIAL', status: 'ACTIVE', loanEndDate: null })
    expect(await service.listReadersForChannel('chat')).toContain('joiner')
  })

  it('gives a stand-in coach the team chat while their session runs', async () => {
    const { service, prisma } = setup('MEMBERS', 'TEAM')
    prisma.rows('user').push({ id: 'standin', name: 'standin', dateOfBirth: new Date('1980-01-01'), deletedAt: null })
    prisma.rows('membership').push({ id: 'standin', userId: 'standin', clubId: 'club', role: 'MEMBER', operationalRoles: [] })
    expect(await service.listReadersForChannel('chat')).not.toContain('standin')
    prisma.rows('actingSession').push({ id: 'as-1', actorUserId: 'standin', teamId: 'team', clubId: 'club', role: 'COACH', endedAt: null, expiresAt: new Date(Date.now() + 3_600_000) })
    expect(await service.listReadersForChannel('chat')).toContain('standin')
  })

  it('gives a parent linked through their child the team chat', async () => {
    const { service, prisma } = setup('MEMBERS', 'TEAM')
    prisma.rows('user').push({ id: 'mum', name: 'mum', dateOfBirth: new Date('1980-01-01'), deletedAt: null })
    prisma.rows('membership').push({ id: 'mum', userId: 'mum', clubId: 'club', role: 'PARENT', operationalRoles: [] })
    prisma.rows('guardianRelationship').push({ id: 'g-1', clubId: 'club', teamId: 'team', parentUserId: 'mum', playerUserId: 'player' })
    expect(await service.listReadersForChannel('chat')).toContain('mum')
  })

  it('never lets a coach remove the club owner', async () => {
    const { service } = setup('MEMBERS', 'TEAM')
    await expect(service.removeChannelMember('coach', 'club', 'chat', 'owner')).rejects.toThrow(ForbiddenException)
  })
})
