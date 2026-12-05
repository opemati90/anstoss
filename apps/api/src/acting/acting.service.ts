import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { TeamRole } from '@prisma/client'
import {
  ActingSessionForbiddenError,
  ActingSessionNotActiveError,
  ActingSessionTeamNotFoundError,
  type ActingCandidatesResponse,
  type ActingSessionDto,
  type CurrentActingSessionResponse,
  type StartActingSessionInput,
} from '@anstoss/shared'
import { PrismaService } from '../prisma/prisma.service'
import { tenantContext } from '../prisma/tenant.context'
import { AuditService } from '../audit/audit.service'
import { PushService } from '../push/push.service'
import { activeTeamAccessWhere } from '../teams/active-team-access'
import { effectiveAbsence } from '../teams/squad-count'
import {
  actingAttribution,
  actingScopeFor,
  activeActingSessionWhere,
  type ActingScope,
} from './acting-access'

type SessionRow = {
  id: string
  clubId: string
  teamId: string
  role: string
  reason: string | null
  startedAt: Date
  expiresAt: Date
  endedAt: Date | null
  team: { displayName: string | null; name: string }
}

type CandidateTeamRow = {
  id: string
  displayName: string | null
  name: string
  access: Array<{ userId: string; role: string; user: { name: string | null } | null }>
  members: Array<{ userId: string; absence: string | null; absenceUntil: Date | null }>
}

const SESSION_INCLUDE = { team: { select: { displayName: true, name: true } } } as const

function toDto(row: SessionRow): ActingSessionDto {
  return {
    id: row.id,
    clubId: row.clubId,
    teamId: row.teamId,
    teamName: row.team.displayName || row.team.name,
    role: 'COACH',
    reason: row.reason,
    startedAt: row.startedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
  }
}

/**
 * Vorschau und Vertretung (redesign 29/31, REVAMP_HANDOFF "Vorschau und
 * Vertretung"): Vorstand (any team) or a Teammanager (own team) stands in as
 * a team's coach for 15, 30 or 60 minutes. While the session runs,
 * TeamsService grants coach-level permissions for that team. Starting
 * replaces any running session of the same actor.
 */
@Injectable()
export class ActingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ActingService.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly push: PushService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /**
   * Live chat connections were authorized while a session ran; drop them when
   * it ends or runs out so the stand-in stops receiving messages. Expiry is
   * found by a sweep over the database (survives restarts and deploys).
   */
  private dropLiveAccess(userId: string) {
    this.events?.emit('realtime.access.changed', { userId })
  }

  private sweepTimer: NodeJS.Timeout | null = null
  /** Sessions finishing after this moment still need their chat closed. */
  private sweptUntil = new Date(Date.now() - 60 * 60_000)

  onModuleInit() {
    if (!this.events || process.env.NODE_ENV === 'test') return
    this.sweepTimer = setInterval(() => {
      this.sweepFinishedSessions().catch((error) => {
        this.sweepLogger.warn(`Stand-in sweep failed, retrying next minute: ${String(error)}`)
      })
    }, 60_000)
    this.sweepTimer.unref?.()
  }

  onModuleDestroy() {
    if (this.sweepTimer) clearInterval(this.sweepTimer)
  }

  private readonly sweepLogger = new Logger('ActingSessionSweep')

  /**
   * Close live chat for sessions that ended or expired since the last
   * successful sweep. The window only moves on once every disconnect went
   * through, so a failure is retried. People who already run a newer
   * session were disconnected when they switched and are left alone.
   */
  private sweeping = false

  async sweepFinishedSessions(now = new Date()): Promise<number> {
    // One sweep at a time; a slow one simply delays the next.
    if (this.sweeping) return 0
    this.sweeping = true
    try {
      return await this.sweepWindow(now)
    } finally {
      this.sweeping = false
    }
  }

  /** Sessions already handled, by id, kept while they are inside the overlap. */
  private readonly handled = new Map<string, number>()

  private async sweepWindow(now: Date): Promise<number> {
    // Look back five extra minutes: an end written just before a sweep can
    // become visible only after it. Handled sessions are not repeated.
    const since = new Date(this.sweptUntil.getTime() - 5 * 60_000)
    const rows = await this.prisma.actingSession.findMany({
      where: {
        OR: [
          { endedAt: { gt: since, lte: now } },
          { endedAt: null, expiresAt: { gt: since, lte: now } },
        ],
      },
      select: { id: true, actorUserId: true },
    })
    const fresh = (rows ?? []).filter((row) => !this.handled.has(row.id))
    const actors = Array.from(new Set(fresh.map((row) => row.actorUserId)))
    const running = actors.length
      ? new Set(((await this.prisma.actingSession.findMany({
          where: { actorUserId: { in: actors }, endedAt: null, expiresAt: { gt: now } },
          select: { actorUserId: true },
        })) ?? []).map((row) => row.actorUserId))
      : new Set<string>()
    const due = actors.filter((id) => !running.has(id))
    for (const userId of due) {
      // The chat handler surfaces failures (so this rejects and the session is
      // retried); the other live channels (events, live ticker) are closed too.
      await this.events?.emitAsync('acting.session.finished', { userId })
      await this.events?.emitAsync('realtime.access.changed', { userId })
    }
    for (const row of fresh) this.handled.set(row.id, now.getTime())
    if (now > this.sweptUntil) this.sweptUntil = now
    const keepAfter = now.getTime() - 10 * 60_000
    for (const [id, at] of this.handled) if (at < keepAfter) this.handled.delete(id)
    return due.length
  }

  /**
   * Teams the caller may stand in for: in scope (any team for Vorstand, own
   * teams for a Teammanager), not already coached by the caller, with the
   * head coach; teams whose head coach is AWAY come first.
   */
  async candidates(clubId: string, userId: string): Promise<ActingCandidatesResponse> {
    const scope = await this.scopeFor(clubId, userId)
    const ownTeamIds = scope === 'TEAM_MANAGER' ? await this.ownTeamIds(userId, clubId) : null
    const teams = (await this.prisma.team.findMany({
      where: { clubId, ...(ownTeamIds ? { id: { in: ownTeamIds } } : {}) },
      select: {
        id: true,
        displayName: true,
        name: true,
        access: {
          where: {
            role: { in: [TeamRole.HEAD_COACH, TeamRole.ASSISTANT_COACH] },
            ...activeTeamAccessWhere(),
          },
          select: { userId: true, role: true, user: { select: { name: true } } },
        },
        // Kader: holiday / suspension lives on the roster row.
        members: { select: { userId: true, absence: true, absenceUntil: true } },
      },
      orderBy: { createdAt: 'asc' },
    })) as unknown as CandidateTeamRow[]
    const now = new Date()
    const items = teams
      .filter((team) => !team.access.some((access) => access.userId === userId))
      .map((team) => {
        const head = team.access.find((access) => access.role === TeamRole.HEAD_COACH) ?? null
        const roster = head ? team.members.find((m) => m.userId === head.userId) : undefined
        return {
          teamId: team.id,
          teamName: team.displayName || team.name,
          headCoachName: head?.user?.name ?? null,
          coachAway: roster
            ? effectiveAbsence(roster.absence, roster.absenceUntil, now).absence === 'AWAY'
            : false,
        }
      })
      .sort((a, b) => Number(b.coachAway) - Number(a.coachAway))
    return { items }
  }

  async start(
    clubId: string,
    userId: string,
    input: StartActingSessionInput,
  ): Promise<ActingSessionDto> {
    const scope = await this.scopeFor(clubId, userId)
    const team = await this.prisma.team.findFirst({
      where: { id: input.teamId, clubId },
      select: { id: true, displayName: true, name: true },
    })
    if (!team) {
      throw new ActingSessionTeamNotFoundError(`Team ${input.teamId} not in club ${clubId}`)
    }
    if (scope === 'TEAM_MANAGER' && !(await this.ownTeamIds(userId, clubId)).includes(team.id)) {
      throw new ActingSessionForbiddenError(`Team manager ${userId} is not in team ${team.id}`)
    }

    const now = new Date()
    const expiresAt = new Date(now.getTime() + input.durationMin * 60_000)
    const row = (await this.prisma.$transaction(async (tx) => {
      await tx.actingSession.updateMany({
        where: { ...activeActingSessionWhere(userId, now), clubId },
        data: { endedAt: now },
      })
      return tx.actingSession.create({
        data: {
          clubId,
          actorUserId: userId,
          teamId: team.id,
          role: input.role,
          reason: input.reason ?? null,
          startedAt: now,
          expiresAt,
        },
        include: SESSION_INCLUDE,
      })
    })) as SessionRow
    // A replaced session ends now (its expiry is picked up by the sweep).
    this.dropLiveAccess(userId)

    const actor = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    })
    const actorName = actor?.name || (scope === 'BOARD' ? 'Vorstand' : 'Teammanager')
    const teamName = team.displayName || team.name

    await this.audit.log({
      clubId,
      type: 'acting_session.started',
      actorType: 'user',
      actorId: userId,
      actorLabel: actingAttribution(actorName, scope),
      summary: `${actingAttribution(actorName, scope)} · ${teamName} · ${input.durationMin} Min`,
      metadata: {
        actingSessionId: row.id,
        teamId: team.id,
        durationMin: input.durationMin,
        expiresAt: expiresAt.toISOString(),
        reason: input.reason ?? null,
      },
    })

    await this.notifyHeadCoaches(clubId, team.id, userId, {
      actorName,
      teamName,
      minutes: input.durationMin,
    })

    return toDto(row)
  }

  /** DELETE /acting-sessions/:id — only the actor ends their own session. */
  async end(sessionId: string, userId: string): Promise<ActingSessionDto> {
    const now = new Date()
    // No club in the route: this read is filtered by actor explicitly.
    const current = await this.prisma.actingSession.findFirst({
      where: { id: sessionId, ...activeActingSessionWhere(userId, now) },
      select: { id: true, clubId: true },
    })
    if (!current) {
      throw new ActingSessionNotActiveError(`No active acting session ${sessionId} for ${userId}`)
    }
    // Tenant-scoped write: run it inside the session's club context.
    const row = (await tenantContext.run({ clubId: current.clubId, userId }, () =>
      this.prisma.actingSession.update({
        where: { id: current.id },
        data: { endedAt: now },
        include: SESSION_INCLUDE,
      }),
    )) as SessionRow

    // Revoke first: the audit write must not be able to skip it.
    this.dropLiveAccess(userId)
    await this.audit.log({
      clubId: row.clubId,
      type: 'acting_session.ended',
      actorType: 'user',
      actorId: userId,
      actorLabel: null,
      summary: `Vertretung beendet · ${row.team.displayName || row.team.name}`,
      metadata: { actingSessionId: row.id, teamId: row.teamId },
    })
    return toDto(row)
  }

  async current(userId: string): Promise<CurrentActingSessionResponse> {
    const row = (await this.prisma.actingSession.findFirst({
      where: activeActingSessionWhere(userId),
      orderBy: { startedAt: 'desc' },
      include: SESSION_INCLUDE,
    })) as SessionRow | null
    return { session: row ? toDto(row) : null }
  }

  private async scopeFor(clubId: string, userId: string): Promise<ActingScope> {
    const membership = await this.prisma.membership.findUnique({
      where: { userId_clubId: { userId, clubId } },
      select: { role: true, operationalRoles: true },
    })
    const scope = actingScopeFor(membership)
    if (!scope) {
      throw new ActingSessionForbiddenError(`User ${userId} may not act as coach in ${clubId}`)
    }
    return scope
  }

  /** Teams the user belongs to (any active team role) in this club. */
  private async ownTeamIds(userId: string, clubId: string): Promise<string[]> {
    const rows = await this.prisma.teamAccess.findMany({
      where: { userId, clubId, ...activeTeamAccessWhere() },
      select: { teamId: true },
    })
    return rows.map((row: { teamId: string }) => row.teamId)
  }

  private async notifyHeadCoaches(
    clubId: string,
    teamId: string,
    actorUserId: string,
    data: { actorName: string; teamName: string; minutes: number },
  ) {
    const coaches = await this.prisma.teamAccess.findMany({
      where: { teamId, role: TeamRole.HEAD_COACH, ...activeTeamAccessWhere() },
      select: { userId: true },
    })
    const recipients = Array.from(
      new Set(coaches.map((c: { userId: string }) => c.userId)),
    ).filter((id) => id !== actorUserId)
    for (const coachId of recipients) {
      // A failed push must not undo the session; the inbox entry and the
      // audit log still record it.
      await this.push
        .sendToUserLocalized(
          coachId,
          'ACTING_SESSION_STARTED',
          data,
          { type: 'acting_session', clubId, teamId },
          { clubId },
        )
        .catch((error: unknown) =>
          this.logger.warn(`Acting-session push to ${coachId} failed: ${String(error)}`),
        )
    }
  }
}
