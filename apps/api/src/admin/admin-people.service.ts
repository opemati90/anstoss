import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { MembershipRole, Prisma, TeamRole } from '@prisma/client'
import { getAge } from '../auth/age-gate.service'
import type {
  AdminAddMemberInput,
  AdminClubOverviewQuery,
  AdminJoinDecisionInput,
  AdminSetMemberRoleInput,
} from '@anstoss/shared'
import { PrismaService } from '../prisma/prisma.service'
import { tenantContext } from '../prisma/tenant.context'
import { ClubsService } from '../clubs/clubs.service'
import { JoinRequestsService } from '../clubs/join-requests.service'
import { assertClubAdministratorCapacity } from '../clubs/club-admin-capacity'
import { ClubEntitlementsService } from '../billing/club-entitlements.service'
import { activeTeamAccessWhere } from '../teams/active-team-access'
import type { PlatformAdminActor } from './platform-admin.types'

/** Who to name in the audit log. The admin-key actor has no id. */
function label(actor: PlatformAdminActor) {
  return actor.email || actor.name || 'Platform admin'
}

const STAFF: MembershipRole[] = [MembershipRole.OWNER, MembershipRole.ADMIN, MembershipRole.COACH]
const MEMBER_CAP = 500

/**
 * Platform-admin view of clubs and the people in them, plus the few actions a
 * platform admin needs to help a club get going: change a role, add or remove
 * someone, decide a join request. Each action reuses the rules the club's own
 * admins are held to (owner untouchable, three-admin limit, coaches must be
 * moved off their teams first, seat limits) and writes an audit entry naming
 * the platform admin.
 */
@Injectable()
export class AdminPeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clubs: ClubsService,
    private readonly joinRequests: JoinRequestsService,
    private readonly entitlements: ClubEntitlementsService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** One row per club with the numbers that say whether it is set up. */
  async clubOverview(q: AdminClubOverviewQuery) {
    const where: Prisma.ClubWhereInput = q.search
      ? { OR: ['name', 'slug', 'city'].map((key) => ({ [key]: { contains: q.search, mode: 'insensitive' } })) }
      : {}
    const [clubs, total] = await Promise.all([
      this.prisma.club.findMany({
        where,
        take: q.limit,
        skip: q.offset,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          slug: true,
          city: true,
          createdAt: true,
          _count: { select: { teams: true } },
          memberships: {
            where: { role: MembershipRole.OWNER },
            take: 1,
            select: { user: { select: { id: true, name: true, email: true } } },
          },
        },
      }),
      this.prisma.club.count({ where }),
    ])
    const ids = clubs.map((club) => club.id)
    const now = new Date()
    const [byRole, pending, links, coachedTeams] = ids.length
      ? await Promise.all([
          this.prisma.membership.groupBy({ by: ['clubId', 'role'], where: { clubId: { in: ids } }, _count: { _all: true } }),
          this.prisma.joinRequest.groupBy({ by: ['clubId'], where: { clubId: { in: ids }, status: 'PENDING' }, _count: { _all: true } }),
          this.prisma.inviteCampaign.groupBy({ by: ['clubId'], where: { clubId: { in: ids }, status: 'ACTIVE', expiresAt: { gt: now } }, _count: { _all: true } }),
          this.prisma.teamAccess.findMany({
            where: { clubId: { in: ids }, role: { in: [TeamRole.HEAD_COACH, TeamRole.ASSISTANT_COACH] }, ...activeTeamAccessWhere(now) },
            select: { clubId: true, teamId: true },
            distinct: ['clubId', 'teamId'],
          }),
        ])
      : [[], [], [], []]
    const counts = (clubId: string, role: MembershipRole) =>
      byRole.find((row) => row.clubId === clubId && row.role === role)?._count._all ?? 0
    return {
      total,
      offset: q.offset,
      limit: q.limit,
      rows: clubs.map((club) => {
        const players = counts(club.id, 'PLAYER')
        const coaches = counts(club.id, 'COACH')
        const admins = counts(club.id, 'ADMIN') + counts(club.id, 'OWNER')
        const pendingRequests = pending.find((row) => row.clubId === club.id)?._count._all ?? 0
        const inviteLinks = links.find((row) => row.clubId === club.id)?._count._all ?? 0
        const teamsWithCoach = coachedTeams.filter((row) => row.clubId === club.id).length
        return {
          id: club.id,
          name: club.name,
          slug: club.slug,
          city: club.city,
          createdAt: club.createdAt,
          owner: club.memberships[0]?.user ?? null,
          counts: { players, coaches, admins, parents: counts(club.id, 'PARENT'), teams: club._count.teams, pendingRequests, inviteLinks },
          // The "getting started" checklist the page shows per club.
          setup: {
            hasTeam: club._count.teams > 0,
            everyTeamHasCoach: club._count.teams > 0 && teamsWithCoach >= club._count.teams,
            hasPlayers: players > 0,
            hasInviteLink: inviteLinks > 0,
          },
        }
      }),
    }
  }

  /** Everyone in one club, who is waiting to join, its teams and live links. */
  async clubPeople(clubId: string) {
    const club = await this.prisma.club.findUnique({ where: { id: clubId }, select: { id: true, name: true, slug: true, city: true } })
    if (!club) throw new NotFoundException('Club not found')
    const now = new Date()
    const [members, total, pending, teams, links] = await Promise.all([
      this.prisma.membership.findMany({
        where: { clubId },
        take: MEMBER_CAP,
        orderBy: [{ createdAt: 'asc' }],
        select: {
          userId: true,
          role: true,
          operationalRoles: true,
          createdAt: true,
          user: {
            select: {
              name: true,
              email: true,
              deletedAt: true,
              teamAccess: {
                where: { clubId, ...activeTeamAccessWhere(now) },
                select: { role: true, team: { select: { id: true, displayName: true } } },
              },
            },
          },
        },
      }),
      this.prisma.membership.count({ where: { clubId } }),
      this.prisma.joinRequest.findMany({
        where: { clubId, status: 'PENDING' },
        orderBy: [{ createdAt: 'asc' }],
        take: 100,
        select: {
          id: true,
          revision: true,
          role: true,
          createdAt: true,
          message: true,
          user: { select: { id: true, name: true, email: true } },
          teamId: true,
        },
      }),
      this.prisma.team.findMany({ where: { clubId }, orderBy: [{ displayName: 'asc' }], select: { id: true, displayName: true } }),
      this.prisma.inviteCampaign.findMany({
        where: { clubId, status: 'ACTIVE', expiresAt: { gt: now } },
        orderBy: [{ createdAt: 'desc' }],
        take: 20,
        select: { id: true, code: true, role: true, type: true, useCount: true, maxUses: true, expiresAt: true, team: { select: { displayName: true } } },
      }),
    ])
    const rank: Record<string, number> = { OWNER: 0, ADMIN: 1, COACH: 2, PLAYER: 3, PARENT: 4 }
    return {
      club,
      total,
      truncated: total > members.length,
      members: members
        .map((m) => ({
          userId: m.userId,
          name: m.user.name,
          email: m.user.email,
          role: m.role,
          operationalRoles: m.operationalRoles,
          joinedAt: m.createdAt,
          deleted: m.user.deletedAt !== null,
          teams: m.user.teamAccess.map((a) => ({ teamId: a.team.id, teamName: a.team.displayName, role: a.role })),
        }))
        .sort((a, b) => (rank[a.role] ?? 9) - (rank[b.role] ?? 9) || (a.name ?? '').localeCompare(b.name ?? '', 'de')),
      pendingRequests: pending.map((p) => ({
        id: p.id,
        revision: p.revision,
        role: p.role,
        createdAt: p.createdAt,
        message: p.message,
        user: p.user,
        team: teams.find((team) => team.id === p.teamId) ?? null,
      })),
      teams,
      inviteLinks: links.map((l) => ({ ...l, url: `https://anstoss.io/join/${encodeURIComponent(club.slug)}/${encodeURIComponent(l.code)}` })),
    }
  }

  async changeMemberRole(clubId: string, userId: string, input: AdminSetMemberRoleInput, actor: PlatformAdminActor) {
    const nextRole = input.role as MembershipRole
    const result = await tenantContext.run({ clubId, userId: actor.id ?? 'platform-admin' }, () =>
      this.prisma.$transaction(async (tx) => {
        // Same locks as the club's own role change and removal.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner:${clubId}`}))`
        const target = await tx.membership.findUnique({
          where: { userId_clubId: { userId, clubId } },
          select: { role: true, user: { select: { name: true } } },
        })
        if (!target) throw new NotFoundException('That person is not in this club')
        if (target.role === MembershipRole.OWNER) {
          throw new BadRequestException('The club owner cannot be changed here')
        }
        if (target.role === nextRole) return { changed: false, name: target.user.name, from: target.role }
        await assertClubAdministratorCapacity(tx, clubId, target.role, nextRole)
        if (!STAFF.includes(nextRole)) {
          const coaching = await tx.teamAccess.count({
            where: {
              clubId,
              userId,
              role: { in: [TeamRole.HEAD_COACH, TeamRole.ASSISTANT_COACH] },
              ...activeTeamAccessWhere(),
            },
          })
          if (coaching > 0) {
            throw new BadRequestException('Take this person off their coaching teams before making them a player or parent')
          }
        }
        await tx.membership.update({ where: { userId_clubId: { userId, clubId } }, data: { role: nextRole } })
        await tx.auditLog.create({
          data: {
            clubId,
            type: 'platform_admin.member_role_changed',
            actorType: 'admin',
            actorId: actor.id,
            actorLabel: label(actor),
            summary: `Changed ${target.user.name ?? userId} from ${target.role} to ${nextRole}`,
            metadata: { userId, from: target.role, to: nextRole },
          },
        })
        return { changed: true, name: target.user.name, from: target.role }
      }),
    )
    if (result.changed) this.events?.emit('realtime.access.changed', { userId })
    return { ok: true, ...result, role: nextRole }
  }

  async removeMember(clubId: string, userId: string, actor: PlatformAdminActor) {
    return this.clubs.removeMemberAsPlatformAdmin(clubId, userId, { id: actor.id, label: label(actor) })
  }

  /** Adds an existing account to a club. Accounts that do not exist yet join with a link. */
  async addMember(clubId: string, input: AdminAddMemberInput, actor: PlatformAdminActor) {
    const club = await this.prisma.club.findUnique({ where: { id: clubId }, select: { id: true, name: true } })
    if (!club) throw new NotFoundException('Club not found')
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: input.email, mode: 'insensitive' }, deletedAt: null },
      select: { id: true, name: true, dateOfBirth: true },
    })
    if (!user) {
      throw new NotFoundException({ code: 'NO_ACCOUNT', message: 'No account with that email yet. Send them the club invite link instead.' })
    }
    const role = input.role as MembershipRole
    // Under-16s need a parent's consent for their team, which only the in-app
    // join flow collects. Adding by email would skip it, so it is adults only.
    if ((role === MembershipRole.PLAYER || role === MembershipRole.COACH) && (!user.dateOfBirth || getAge(user.dateOfBirth) < 16)) {
      throw new BadRequestException({
        code: 'NEEDS_CONSENT_FLOW',
        message: 'This person is under 16 or has no birth date on file. They join with the club invite link so a parent can approve.',
      })
    }
    const teamRole = role === MembershipRole.COACH ? TeamRole.ASSISTANT_COACH : role === MembershipRole.PARENT ? TeamRole.PARENT : TeamRole.PLAYER
    if (role === MembershipRole.PARENT && input.teamId) {
      throw new BadRequestException('Parents are linked to a child, not added to a team here')
    }
    await tenantContext.run({ clubId, userId: actor.id ?? 'platform-admin' }, () =>
      this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${user.id}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner:${clubId}`}))`
        const stillActive = await tx.user.findFirst({ where: { id: user.id, deletedAt: null }, select: { id: true } })
        if (!stillActive) throw new NotFoundException({ code: 'NO_ACCOUNT', message: 'That account no longer exists.' })
        const waiting = await tx.joinRequest.count({ where: { clubId, userId: user.id, status: 'PENDING' } })
        if (waiting > 0) {
          throw new ConflictException({ code: 'HAS_PENDING_REQUEST', message: 'They already asked to join. Approve their request from the Waiting to join list.' })
        }
        const existing = await tx.membership.findUnique({ where: { userId_clubId: { userId: user.id, clubId } }, select: { role: true } })
        if (existing) throw new ConflictException({ code: 'ALREADY_MEMBER', message: 'That person is already in this club.' })
        if (input.teamId) {
          const team = await tx.team.findFirst({ where: { id: input.teamId, clubId }, select: { id: true } })
          if (!team) throw new BadRequestException('That team does not belong to this club')
        }
        if (role === MembershipRole.PLAYER) await this.entitlements.assertCanActivatePlayer(clubId, user.id, tx)
        await tx.membership.create({ data: { userId: user.id, clubId, role } })
        if (input.teamId) {
          await tx.teamAccess.upsert({
            where: { teamId_userId_role: { teamId: input.teamId, userId: user.id, role: teamRole } },
            create: { clubId, teamId: input.teamId, userId: user.id, role: teamRole, phase: 'FULL', status: 'ACTIVE' },
            update: { phase: 'FULL', status: 'ACTIVE' },
          })
          if (teamRole === TeamRole.PLAYER) {
            await tx.teamMember.upsert({
              where: { teamId_userId: { teamId: input.teamId, userId: user.id } },
              create: { teamId: input.teamId, userId: user.id },
              update: { operationalStatus: 'ACTIVE' },
            })
          }
        }
        await tx.auditLog.create({
          data: {
            clubId,
            type: 'platform_admin.member_added',
            actorType: 'admin',
            actorId: actor.id,
            actorLabel: label(actor),
            summary: `Added ${user.name ?? user.id} as ${role}`,
            metadata: { userId: user.id, role, teamId: input.teamId ?? null },
          },
        })
      }),
    )
    this.events?.emit('realtime.access.changed', { userId: user.id })
    return { ok: true, userId: user.id, name: user.name, role }
  }

  async decideJoinRequest(clubId: string, requestId: string, input: AdminJoinDecisionInput, actor: PlatformAdminActor) {
    const reviewer = { label: label(actor) }
    const body = { revision: input.revision, reason: input.reason }
    const run = () =>
      input.decision === 'APPROVE'
        ? this.joinRequests.approve(clubId, requestId, reviewer, body)
        : this.joinRequests.reject(clubId, requestId, reviewer, body)
    const result = await tenantContext.run({ clubId, userId: actor.id ?? 'platform-admin' }, run)
    return { ok: true, ...result }
  }
}
