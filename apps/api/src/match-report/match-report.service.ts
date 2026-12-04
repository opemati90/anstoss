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
}

/** Kick-off opens the report; two days after the final whistle closes it. */
export function matchReportWindow(event: { date: Date; durationMin: number | null }) {
  const opensAt = event.date
  const fullTime = new Date(
    opensAt.getTime() + (event.durationMin ?? MATCH_REPORT_DEFAULT_DURATION_MIN) * 60_000,
  )
  const closesAt = new Date(fullTime.getTime() + MATCH_REPORT_WINDOW_HOURS * 3_600_000)
  return { opensAt, closesAt }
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
    if (!(await this.isTeamPlayer(event.teamId, userId))) {
      throw new BadRequestException('Only players on this team can report their own numbers')
    }
    const window = matchReportWindow(event)
    if (now < window.opensAt) {
      throw new BadRequestException('Numbers can be entered once the match has kicked off')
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
    if (!(await this.isTeamPlayer(event.teamId, playerUserId))) {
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
    if (!(await this.isTeamMember(event.teamId, userId))) {
      throw new BadRequestException('Only members of this team can vote')
    }
    const window = matchReportWindow(event)
    if (now < window.opensAt || now > window.closesAt) {
      throw new BadRequestException('Voting is open for two days after the match')
    }
    if (playerUserId === userId) {
      throw new BadRequestException('You cannot vote for yourself')
    }
    if (!(await this.isTeamPlayer(event.teamId, playerUserId))) {
      throw new BadRequestException("That player is not on this team's roster")
    }
    await this.prisma.matchMotmVote.upsert({
      where: { eventId_voterUserId: { eventId: event.id, voterUserId: userId } },
      create: { clubId: event.clubId, eventId: event.id, voterUserId: userId, playerUserId },
      update: { playerUserId },
    })
    return this.buildReport(event, userId, now)
  }

  private async loadMatch(clubId: string, eventId: string): Promise<MatchEvent> {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, clubId, type: 'MATCH', cancelledAt: null },
      select: { id: true, clubId: true, teamId: true, date: true, durationMin: true },
    })
    if (!event) throw new NotFoundException('Match not found')
    return event
  }

  private async upsertStat(event: MatchEvent, playerUserId: string, editorId: string, input: MatchStatInput) {
    await this.prisma.matchPlayerStat.upsert({
      where: { eventId_userId: { eventId: event.id, userId: playerUserId } },
      create: {
        clubId: event.clubId,
        eventId: event.id,
        userId: playerUserId,
        goals: input.goals,
        assists: input.assists,
        updatedById: editorId,
      },
      update: { goals: input.goals, assists: input.assists, updatedById: editorId },
    })
  }

  private async isTeamPlayer(teamId: string, userId: string) {
    const access = await this.prisma.teamAccess.findFirst({
      where: { teamId, userId, role: 'PLAYER', ...activeTeamAccessWhere() },
      select: { id: true },
    })
    return Boolean(access)
  }

  private async isTeamMember(teamId: string, userId: string) {
    const access = await this.prisma.teamAccess.findFirst({
      where: { teamId, userId, ...activeTeamAccessWhere() },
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
    const started = now >= window.opensAt
    const isOpen = started && now <= window.closesAt

    const [roster, stats, votes, isPlayer, isMember, canManage] = await Promise.all([
      this.prisma.teamAccess.findMany({
        where: { teamId: event.teamId, role: 'PLAYER', ...activeTeamAccessWhere() },
        select: { user: { select: { id: true, name: true } } },
      }),
      this.prisma.matchPlayerStat.findMany({
        where: { eventId: event.id },
        select: { userId: true, goals: true, assists: true },
      }),
      this.prisma.matchMotmVote.findMany({
        where: { eventId: event.id },
        select: { voterUserId: true, playerUserId: true },
      }),
      this.isTeamPlayer(event.teamId, userId),
      this.isTeamMember(event.teamId, userId),
      this.canManage(userId, event.teamId),
    ])
    const members = await this.prisma.teamMember.findMany({
      where: { teamId: event.teamId, userId: { in: roster.map((entry) => entry.user.id) } },
      select: { userId: true, jerseyNumber: true },
    })
    const jersey = new Map(members.map((member) => [member.userId, member.jerseyNumber]))
    const statBy = new Map(stats.map((stat) => [stat.userId, stat]))
    const voteCount = new Map<string, number>()
    for (const vote of votes) {
      voteCount.set(vote.playerUserId, (voteCount.get(vote.playerUserId) ?? 0) + 1)
    }

    const seen = new Set<string>()
    const players = roster
      .map((entry) => entry.user)
      .filter((user) => (seen.has(user.id) ? false : (seen.add(user.id), true)))
      .map((user) => ({
        userId: user.id,
        name: user.name ?? '',
        jerseyNumber: jersey.get(user.id) ?? null,
        goals: statBy.get(user.id)?.goals ?? 0,
        assists: statBy.get(user.id)?.assists ?? 0,
        motmVotes: voteCount.get(user.id) ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))

    return {
      eventId: event.id,
      opensAt: window.opensAt.toISOString(),
      closesAt: window.closesAt.toISOString(),
      isOpen,
      canReportOwn: isOpen && isPlayer,
      canEditAll: started && canManage,
      canVote: isOpen && isMember,
      myUserId: isPlayer ? userId : null,
      myVote: votes.find((vote) => vote.voterUserId === userId)?.playerUserId ?? null,
      totalVotes: votes.length,
      players,
    }
  }
}
