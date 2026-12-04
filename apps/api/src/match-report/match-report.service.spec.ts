import { BadRequestException, NotFoundException } from '@nestjs/common'
import { MatchReportService, matchReportWindow } from './match-report.service'

const KICKOFF = new Date('2026-12-06T14:00:00.000Z')
const DURING_MATCH = new Date('2026-12-06T14:30:00.000Z')
const DURING_WINDOW = new Date('2026-12-07T10:00:00.000Z')
const AFTER_WINDOW = new Date('2026-12-09T12:00:00.000Z')

type Access = {
  userId: string
  role: 'PLAYER' | 'HEAD_COACH' | 'PARENT'
  phase?: 'FULL' | 'TRIAL'
  joined?: Date
}

function setup(
  opts: {
    access?: Access[]
    manager?: string[]
    rsvpYes?: string[]
    lineup?: unknown
  } = {},
) {
  const access: Access[] = opts.access ?? [
    { userId: 'mia', role: 'PLAYER' },
    { userId: 'leo', role: 'PLAYER' },
    { userId: 'ben', role: 'PLAYER' },
    { userId: 'coach', role: 'HEAD_COACH' },
    { userId: 'mum', role: 'PARENT' },
    { userId: 'trial', role: 'PLAYER', phase: 'TRIAL' },
    { userId: 'late', role: 'PLAYER', joined: new Date('2026-12-07T09:00:00.000Z') },
  ]
  const managers = new Set(opts.manager ?? ['coach'])
  const rsvpYes = opts.rsvpYes ?? []
  const stats = new Map<string, { userId: string; goals: number; assists: number }>()
  const votes = new Map<string, { voterUserId: string; playerUserId: string }>()
  const matches = (a: Access, where: any) => {
    const phase = a.phase ?? 'FULL'
    const joined = a.joined ?? new Date('2026-08-01T00:00:00.000Z')
    if (where.userId && a.userId !== where.userId) return false
    if (typeof where.role === 'string' && a.role !== where.role) return false
    if (where.role?.in && !where.role.in.includes(a.role)) return false
    if (where.phase && phase !== where.phase) return false
    if (where.createdAt?.lte && joined > where.createdAt.lte) return false
    return true
  }
  const prisma = {
    event: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 'match-1' && where.type === 'MATCH'
          ? {
              id: 'match-1',
              clubId: 'club-1',
              teamId: 'team-1',
              date: KICKOFF,
              durationMin: 90,
              lineup: opts.lineup ?? null,
            }
          : null,
      ),
    },
    teamAccess: {
      findFirst: jest.fn(async ({ where }: any) => access.find((a) => matches(a, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        access
          .filter((a) => matches(a, where))
          .map((a) => ({
            userId: a.userId,
            createdAt: a.joined ?? new Date('2026-08-01T00:00:00.000Z'),
            user: { id: a.userId, name: a.userId.toUpperCase() },
          })),
      ),
    },
    rsvp: {
      findMany: jest.fn(async () => rsvpYes.map((userId) => ({ userId }))),
    },
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        where.id.in.map((id: string) => ({ id, name: id.toUpperCase() })),
      ),
    },
    teamMember: { findMany: jest.fn(async () => [{ userId: 'mia', jerseyNumber: 9 }]) },
    matchPlayerStat: {
      findMany: jest.fn(async () => [...stats.values()]),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = where.eventId_userId.userId
        stats.set(key, stats.has(key) ? { ...stats.get(key)!, ...update } : create)
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const key = where.eventId_userId.userId
        stats.set(key, { ...stats.get(key)!, ...data })
      }),
    },
    matchMotmVote: {
      findMany: jest.fn(async () => [...votes.values()]),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = where.eventId_voterUserId.voterUserId
        votes.set(key, votes.has(key) ? { ...votes.get(key)!, ...update } : create)
      }),
      update: jest.fn(),
    },
  }
  const teams = {
    assertReadableAccess: jest.fn(async () => ({})),
    assertEventManagementAccess: jest.fn(async (userId: string) => {
      if (!managers.has(userId)) throw new Error('not a manager')
      return {}
    }),
  }
  const service = new MatchReportService(prisma as never, teams as never)
  return { service, prisma, stats, votes }
}

describe('matchReportWindow', () => {
  it('opens at the final whistle and closes two days later', () => {
    const { opensAt, closesAt } = matchReportWindow({ date: KICKOFF, durationMin: 90 })
    expect(opensAt.toISOString()).toBe('2026-12-06T15:30:00.000Z')
    expect(closesAt.toISOString()).toBe('2026-12-08T15:30:00.000Z')
  })

  it('assumes a full match when the event has no duration', () => {
    const { opensAt } = matchReportWindow({ date: KICKOFF, durationMin: null })
    expect(opensAt.toISOString()).toBe('2026-12-06T15:45:00.000Z')
  })
})

describe('MatchReportService', () => {
  it('lets a player enter their own goals and assists inside the window', async () => {
    const { service, stats } = setup()
    const report = await service.saveOwn('club-1', 'match-1', 'mia', { goals: 2, assists: 1 }, DURING_WINDOW)

    expect(stats.get('mia')).toMatchObject({ goals: 2, assists: 1, updatedById: 'mia' })
    expect(report.players.find((p) => p.userId === 'mia')).toMatchObject({ goals: 2, assists: 1, jerseyNumber: 9 })
    expect(report.canReportOwn).toBe(true)
    expect(report.canEditAll).toBe(false)
  })

  it('waits for the final whistle and closes after the two days', async () => {
    const { service } = setup()
    await expect(
      service.saveOwn('club-1', 'match-1', 'mia', { goals: 1, assists: 0 }, DURING_MATCH),
    ).rejects.toThrow('final whistle')
    await expect(
      service.saveOwn('club-1', 'match-1', 'mia', { goals: 1, assists: 0 }, AFTER_WINDOW),
    ).rejects.toThrow('Ask a coach')
  })

  it('keeps parents, trial players and players who joined after kick-off out', async () => {
    const { service } = setup()
    for (const outsider of ['mum', 'trial', 'late', 'coach']) {
      await expect(
        service.saveOwn('club-1', 'match-1', outsider, { goals: 1, assists: 0 }, DURING_WINDOW),
      ).rejects.toBeInstanceOf(BadRequestException)
    }
    const report = await service.getReport('club-1', 'match-1', 'mia', DURING_WINDOW)
    expect(report.players.map((p) => p.userId).sort()).toEqual(['ben', 'leo', 'mia'])
  })

  it('counts only the players who said they could play once the coach recorded that', async () => {
    const { service } = setup({ rsvpYes: ['mia', 'leo'] })
    await expect(
      service.saveOwn('club-1', 'match-1', 'ben', { goals: 3, assists: 0 }, DURING_WINDOW),
    ).rejects.toThrow('part of this match')
    const report = await service.getReport('club-1', 'match-1', 'mia', DURING_WINDOW)
    expect(report.players.map((p) => p.userId).sort()).toEqual(['leo', 'mia'])
  })

  it('counts a player in the line-up even when their access row is newer than the match', async () => {
    const { service } = setup({ lineup: { starters: [{ userId: 'late' }, { userId: 'mia' }], bench: [] } })
    const report = await service.getReport('club-1', 'match-1', 'late', DURING_WINDOW)
    expect(report.players.map((p) => p.userId).sort()).toEqual(['late', 'mia'])
    expect(report.canReportOwn).toBe(true)
  })

  it('treats the saved line-up as taking part', async () => {
    const { service } = setup({ lineup: { starters: [{ userId: 'ben' }], bench: [{ userId: 'leo' }] } })
    const report = await service.getReport('club-1', 'match-1', 'ben', DURING_WINDOW)
    expect(report.players.map((p) => p.userId).sort()).toEqual(['ben', 'leo'])
    expect(report.canReportOwn).toBe(true)
  })

  it('lets a coach correct a player after the window has closed', async () => {
    const { service, stats } = setup()
    const report = await service.saveForPlayer(
      'club-1', 'match-1', 'coach', 'leo', { goals: 3, assists: 0 }, AFTER_WINDOW,
    )
    expect(stats.get('leo')).toMatchObject({ goals: 3, updatedById: 'coach' })
    expect(report.isOpen).toBe(false)
    expect(report.canEditAll).toBe(true)
  })

  it('does not let a player edit someone else', async () => {
    const { service } = setup()
    await expect(
      service.saveForPlayer('club-1', 'match-1', 'mia', 'leo', { goals: 5, assists: 0 }, DURING_WINDOW),
    ).rejects.toThrow('not a manager')
  })

  it('applies a save that lost a first-save race instead of failing', async () => {
    const { service, prisma, stats } = setup()
    stats.set('mia', { userId: 'mia', goals: 0, assists: 0 })
    prisma.matchPlayerStat.upsert.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }))
    await service.saveOwn('club-1', 'match-1', 'mia', { goals: 1, assists: 1 }, DURING_WINDOW)
    expect(prisma.matchPlayerStat.update).toHaveBeenCalled()
    expect(stats.get('mia')).toMatchObject({ goals: 1, assists: 1 })
  })

  it('counts one Man of the Match vote per player or coach and lets them change it', async () => {
    const { service } = setup()
    await service.vote('club-1', 'match-1', 'mia', 'leo', DURING_WINDOW)
    await service.vote('club-1', 'match-1', 'coach', 'leo', DURING_WINDOW)
    let report = await service.vote('club-1', 'match-1', 'leo', 'mia', DURING_WINDOW)
    expect(report.totalVotes).toBe(3)
    expect(report.players.find((p) => p.userId === 'leo')?.motmVotes).toBe(2)

    report = await service.vote('club-1', 'match-1', 'mia', 'leo', DURING_WINDOW)
    expect(report.totalVotes).toBe(3)
    expect(report.myVote).toBe('leo')
  })

  it('keeps parents and trial players from voting', async () => {
    const { service } = setup()
    for (const outsider of ['mum', 'trial']) {
      await expect(service.vote('club-1', 'match-1', outsider, 'leo', DURING_WINDOW)).rejects.toThrow(
        'players and coaches',
      )
    }
    const parentView = await service.getReport('club-1', 'match-1', 'mum', DURING_WINDOW)
    expect(parentView.canVote).toBe(false)
  })

  it('blocks voting for yourself, for someone outside the match and outside the window', async () => {
    const { service } = setup()
    await expect(service.vote('club-1', 'match-1', 'mia', 'mia', DURING_WINDOW)).rejects.toThrow(
      'yourself',
    )
    await expect(service.vote('club-1', 'match-1', 'mia', 'coach', DURING_WINDOW)).rejects.toThrow(
      'part of this match',
    )
    await expect(service.vote('club-1', 'match-1', 'mia', 'leo', DURING_MATCH)).rejects.toThrow(
      'two days',
    )
    await expect(service.vote('club-1', 'match-1', 'mia', 'leo', AFTER_WINDOW)).rejects.toThrow(
      'two days',
    )
  })

  it('ignores votes from people who can no longer vote', async () => {
    const { service, votes } = setup()
    votes.set('gone', { voterUserId: 'gone', playerUserId: 'leo' })
    votes.set('mia', { voterUserId: 'mia', playerUserId: 'leo' })
    const report = await service.getReport('club-1', 'match-1', 'mia', DURING_WINDOW)
    expect(report.totalVotes).toBe(1)
    expect(report.players.find((p) => p.userId === 'leo')?.motmVotes).toBe(1)
  })

  it('only serves matches, not trainings or missing events', async () => {
    const { service } = setup()
    await expect(service.getReport('club-1', 'training-1', 'mia', DURING_WINDOW)).rejects.toBeInstanceOf(
      NotFoundException,
    )
  })
})
