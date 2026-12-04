import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
  MATCH_REPORT_DEFAULT_DURATION_MIN,
  MATCH_REPORT_WINDOW_HOURS,
  type MatchReport,
  type MatchStatInput,
} from '@anstoss/shared'
import { PrismaService } from '../prisma/prisma.service'
import { TeamsService } from '../teams/teams.service'
import { activeTeamAccessWhere } from '../teams/active-team-access'

type MatchEvent = {
  id: string
  clubId: string
  teamId: string
  date: Date
  durationMin: number | null
  lineup: unknown
}

/** The final whistle opens the report; two days later it closes for players. */
export function matchReportWindow(event: { date: Date; durationMin: number | null }) {
  const opensAt = new Date(
    event.date.getTime() + (event.durationMin ?? MATCH_REPORT_DEFAULT_DURATION_MIN) * 60_000,
  )
  const closesAt = new Date(opensAt.getTime() + MATCH_REPORT_WINDOW_HOURS * 3_600_000)
  return { opensAt, closesAt }
}

const COACH_ROLES = ['HEAD_COACH', 'ASSISTANT_COACH'] as const

/** User ids in a saved line-up (starters and bench). */
function lineupUserIds(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const value = raw as { starters?: unknown; bench?: unknown }
  return [value.starters, value.bench]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .map((player) => (player && typeof player === 'object' ? (player as { userId?: unknown }).userId : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
}

/** Unique-constraint race on the first save: someone else created the row. */
function isUniqueViolation(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { code?: string }).code === 'P2002')
}

/**
 * After the match: goals, assists and the Man of the Match vote on a MATCH
 * event. Players report their own numbers and vote while the window is open;
 * coaches and club admins can correct anyone's numbers whenever they need to,
 * for instance when a player asks after the window has closed.
 */
@Injectable()
export class MatchReportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly teamsService: TeamsService,
  ) {}

  async getReport(clubId: string, eventId: string, userId: string, now = new Date()): Promise<MatchReport> {
    const event = await this.loadMatch(clubId, eventId)
    await this.teamsService.assertReadableAccess(userId, event.teamId, { eventId })
    return this.buildReport(event, userId, now)
  }

  /** A player's own numbers, while the window is open. */
  async saveOwn(
    clubId: string,
    eventId: string,
    userId: string,
    input: MatchStatInput,
    now = new Date(),
  ): Promise<MatchReport> {
    const event = await this.loadMatch(clubId, eventId)
    await this.teamsService.assertReadableAccess(userId, event.teamId, { eventId })
    const { players } = await this.participants(event)
    if (!players.has(userId)) {
      throw new BadRequestException('Only players who were part of this match can report their numbers')
    }
    const window = matchReportWindow(event)
    if (now < window.opensAt) {
      throw new BadRequestException('Numbers can be entered after the final whistle')
    }
    if (now > window.closesAt) {
      throw new BadRequestException(
        'The two days for entering your numbers are over. Ask a coach to change them.',
      )
    }
    await this.upsertStat(event, userId, userId, input)
    return this.buildReport(event, userId, now)
  }

  /** Coach or club admin correcting any player, at any time after kick-off. */
  async saveForPlayer(
    clubId: string,
    eventId: string,
    userId: string,
    playerUserId: string,
    input: MatchStatInput,
    now = new Date(),
  ): Promise<MatchReport> {
    const event = await this.loadMatch(clubId, eventId)
    await this.teamsService.assertEventManagementAccess(userId, event.teamId)
    if (now < event.date) {
      throw new BadRequestException('Numbers can be entered once the match has kicked off')
    }
    // A coach may record anyone on the full squad, including a player the
    // squad list missed, so this checks the roster rather than participation.
    if (!(await this.isFullSquadPlayer(event.teamId, playerUserId))) {
      throw new BadRequestException("That player is not on this team's roster")
    }
    await this.upsertStat(event, playerUserId, userId, input)
    return this.buildReport(event, userId, now)
  }

  /** One vote per team member; voting again moves the vote. */
  async vote(
    clubId: string,
    eventId: string,
    userId: string,
    playerUserId: string,
    now = new Date(),
  ): Promise<MatchReport> {
    const event = await this.loadMatch(clubId, eventId)
    await this.teamsService.assertReadableAccess(userId, event.teamId, { eventId })
    const { players, voters } = await this.participants(event)
    if (!voters.has(userId)) {
      throw new BadRequestException("Only the match's players and coaches can vote")
    }
    const window = matchReportWindow(event)
    if (now < window.opensAt || now > window.closesAt) {
      throw new BadRequestException('Voting is open for two days after the match')
    }
    if (playerUserId === userId) {
      throw new BadRequestException('You cannot vote for yourself')
    }
    if (!players.has(playerUserId)) {
      throw new BadRequestException('That player was not part of this match')
    }
    const key = { eventId_voterUserId: { eventId: event.id, voterUserId: userId } }
    try {
      await this.prisma.matchMotmVote.upsert({
        where: key,
        create: { clubId: event.clubId, eventId: event.id, voterUserId: userId, playerUserId },
        update: { playerUserId },
      })
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      await this.prisma.matchMotmVote.update({ where: key, data: { playerUserId } })
    }
    return this.buildReport(event, userId, now)
  }

  private async loadMatch(clubId: string, eventId: string): Promise<MatchEvent> {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, clubId, type: 'MATCH', cancelledAt: null },
      select: { id: true, clubId: true, teamId: true, date: true, durationMin: true, lineup: true },
    })
    if (!event) throw new NotFoundException('Match not found')
    return event
  }

  private async upsertStat(event: MatchEvent, playerUserId: string, editorId: string, input: MatchStatInput) {
    const key = { eventId_userId: { eventId: event.id, userId: playerUserId } }
    const values = { goals: input.goals, assists: input.assists, updatedById: editorId }
    try {
      await this.prisma.matchPlayerStat.upsert({
        where: key,
        create: { clubId: event.clubId, eventId: event.id, userId: playerUserId, ...values },
        update: values,
      })
    } catch (error) {
      // Two first saves at once: the other one created the row; apply ours.
      if (!isUniqueViolation(error)) throw error
      await this.prisma.matchPlayerStat.update({ where: key, data: values })
    }
  }

  /**
   * Who took part. Players: full squad members who were on the team by
   * kick-off and were in the saved line-up, in the nominated squad, or said
   * they could play. When the coach recorded none of that, everyone on the
   * full squad at kick-off counts. Voters: those players and the coaches.
   * Parents and trial players neither vote nor appear.
   */
  private async participants(event: MatchEvent) {
    const [squad, coaches, rsvps] = await Promise.all([
      this.prisma.teamAccess.findMany({
        where: {
          teamId: event.teamId,
          role: 'PLAYER',
          phase: 'FULL',
          ...activeTeamAccessWhere(),
        },
        select: { createdAt: true, user: { select: { id: true, name: true } } },
      }),
      this.prisma.teamAccess.findMany({
        where: { teamId: event.teamId, role: { in: [...COACH_ROLES] }, ...activeTeamAccessWhere() },
        select: { userId: true },
      }),
      this.prisma.rsvp.findMany({
        where: { eventId: event.id, OR: [{ status: 'YES' }, { nominated: true }] },
        select: { userId: true },
      }),
    ])
    const squadById = new Map<string, { id: string; name: string | null; joined: Date }>()
    for (const entry of squad) squadById.set(entry.user.id, { ...entry.user, joined: entry.createdAt })
    const took = new Set([...lineupUserIds(event.lineup), ...rsvps.map((r) => r.userId)])
    const recorded = [...took].some((id) => squadById.has(id))
    // A line-up or a reply proves taking part, however recently the access row
    // was created (a player who rejoined, or claimed their place afterwards).
    // Without either, the squad at kick-off counts.
    const players = new Map(
      [...squadById]
        .filter(([id, user]) => (recorded ? took.has(id) : user.joined <= event.date))
        .map(([id, user]) => [id, { id, name: user.name }]),
    )
    const voters = new Set([...players.keys(), ...coaches.map((c) => c.userId)])
    return { players, voters }
  }

  private async isFullSquadPlayer(teamId: string, userId: string) {
    const access = await this.prisma.teamAccess.findFirst({
      where: { teamId, userId, role: 'PLAYER', phase: 'FULL', ...activeTeamAccessWhere() },
      select: { id: true },
    })
    return Boolean(access)
  }

  private async canManage(userId: string, teamId: string) {
    try {
      await this.teamsService.assertEventManagementAccess(userId, teamId)
      return true
    } catch {
      return false
    }
  }

  private async buildReport(event: MatchEvent, userId: string, now: Date): Promise<MatchReport> {
    const window = matchReportWindow(event)
    // Coaches can record from kick-off; players and votes wait for full time.
    const started = now >= event.date
    const isOpen = now >= window.opensAt && now <= window.closesAt

    const [{ players: eligible, voters }, stats, votes, canManage] = await Promise.all([
      this.participants(event),
      this.prisma.matchPlayerStat.findMany({
        where: { eventId: event.id },
        select: { userId: true, goals: true, assists: true },
      }),
      this.prisma.matchMotmVote.findMany({
        where: { eventId: event.id },
        select: { voterUserId: true, playerUserId: true },
      }),
      this.canManage(userId, event.teamId),
    ])
    // A coach may have recorded a player outside the participants; keep them
    // visible so the numbers can be checked and corrected.
    const listed = new Map(eligible)
    if (canManage) {
      const missing = stats.map((stat) => stat.userId).filter((id) => !listed.has(id))
      if (missing.length > 0) {
        const extra = await this.prisma.user.findMany({
          where: { id: { in: missing } },
          select: { id: true, name: true },
        })
        for (const user of extra) listed.set(user.id, user)
      }
    }
    const members = await this.prisma.teamMember.findMany({
      where: { teamId: event.teamId, userId: { in: [...listed.keys()] } },
      select: { userId: true, jerseyNumber: true },
    })
    const jersey = new Map(members.map((member) => [member.userId, member.jerseyNumber]))
    const statBy = new Map(stats.map((stat) => [stat.userId, stat]))
    // Only votes from people who can still vote, for players still listed.
    const counted = votes.filter((vote) => voters.has(vote.voterUserId) && listed.has(vote.playerUserId))
    const voteCount = new Map<string, number>()
    for (const vote of counted) {
      voteCount.set(vote.playerUserId, (voteCount.get(vote.playerUserId) ?? 0) + 1)
    }

    const players = [...listed.values()]
      .map((user) => ({
        userId: user.id,
        name: user.name ?? '',
        jerseyNumber: jersey.get(user.id) ?? null,
        goals: statBy.get(user.id)?.goals ?? 0,
        assists: statBy.get(user.id)?.assists ?? 0,
        motmVotes: voteCount.get(user.id) ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const isPlayer = eligible.has(userId)

    return {
      eventId: event.id,
      opensAt: window.opensAt.toISOString(),
      closesAt: window.closesAt.toISOString(),
      isOpen,
      canReportOwn: isOpen && isPlayer,
      canEditAll: started && canManage,
      canVote: isOpen && voters.has(userId),
      myUserId: isPlayer ? userId : null,
      myVote: counted.find((vote) => vote.voterUserId === userId)?.playerUserId ?? null,
      totalVotes: counted.length,
      players,
    }
  }
}
