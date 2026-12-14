import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter'
import { Logger } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import type {
  ChatMediaItem,
  ChatMediaTab,
  Channel as SharedChannel,
  ChannelKind,
  ChannelVisibility,
  ChatChannelDetail,
  ChatChannelMember,
  MessageType,
  ModerateChannelMemberInput,
  UpdateChannelDetailsInput,
} from '@anstoss/shared'
import { PrismaService } from '../prisma/prisma.service'
import { TeamsService } from '../teams/teams.service'
import { activeTeamAccessWhere } from '../teams/active-team-access'
import { isYouthTeam } from './youth-team'
import { evaluateGroupSafeguarding, isKnownAdult } from './group-safeguarding'
import { CHAT_MEDIA_PAGE, chatMediaWhere, toChatMediaItems } from './chat-media'
import { TRIAL_ACCESS_STATUSES } from '../marketplace/trial-access'

type AccessCtx = {
  membership?: { role: string } | null
  activeTeamAccess: Array<{ role: string }>
}

/** Raw last-message fields the inbox localizes client-side. */
export type ChannelLastMessageRaw = {
  senderId: string | null
  senderName: string | null
  content: string
  type: MessageType
  createdAt: string
}

/** A readable channel decorated with the caller's unread/mute state. */
export type DecoratedChannel = SharedChannel & {
  teamName: string | null
  muted: boolean
  mutedUntil: string | null
  lastMessageRaw: ChannelLastMessageRaw | null
}

export type ChannelAccessResult = {
  channel: {
    id: string
    clubId: string
    teamId: string | null
    slug: string
    kind: ChannelKind
    name: string
    description: string | null
    archivedAt?: Date | null
    visibility: ChannelVisibility
    createdAt: Date
    updatedAt: Date
  }
  canRead: boolean
  canWrite: boolean
  /** Moderation is distinct from an announcements channel's posting policy. */
  postingSuspended?: boolean
  /** Role context used for the decision (team-scoped for team channels). */
  access: AccessCtx
  /** Manager of the channel's team or a club manager. */
  isManager: boolean
  /**
   * Runs this chat: may rename, delete, add and remove people. Staff of the
   * chat's team (club admins, the team's head/assistant coaches) for team
   * chats and groups; club admins for club-wide chats.
   */
  canRun?: boolean
}

/** A mute is active while muted is set and mutedUntil (if any) is ahead. */
export function isMuteActive(
  row: { muted: boolean; mutedUntil: Date | null } | null | undefined,
  now = new Date(),
): boolean {
  if (!row?.muted) return false
  return !row.mutedUntil || row.mutedUntil.getTime() > now.getTime()
}

type ChannelSeed = {
  slug: string
  kind: ChannelKind
  name: string
  visibility: ChannelVisibility
}

/**
 * A new team starts with two chats: the team and its coaches. Everything else
 * (parents, announcements, groups) is up to the club: any chat can be
 * renamed, deleted, and people added or removed. Existing rows are never
 * re-created or reset, so a chat a club deleted or reshaped stays that way.
 */
const TEAM_CHANNEL_SEEDS: ChannelSeed[] = [
  { slug: 'team', kind: 'TEAM', name: 'Team', visibility: 'MEMBERS' },
  { slug: 'coaches', kind: 'COACHES', name: 'Coaches', visibility: 'COACHES_ONLY' },
]

/** No club-wide chats by default; clubs create the ones they want. */
const CLUB_CHANNEL_SEEDS: ChannelSeed[] = []

@Injectable()
export class ChannelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly teamsService: TeamsService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private readonly logger = new Logger(ChannelsService.name)
  /**
   * Chat revamp (H4): provisioning runs once per process per team/club. The
   * inbox used to seed 4 upserts + 3 find/updates per team on every read.
   * teamId → youth flag it was provisioned with (PARENTS depends on it).
   */
  private readonly provisionedTeams = new Map<string, boolean>()
  private readonly provisionedClubs = new Set<string>()

  /** Channels are provisioned when a team is created (TeamsService emits). */
  @OnEvent('team.created')
  async onTeamCreated(payload: { clubId: string; teamId: string; ageGroup?: string | null }) {
    try {
      await this.ensureTeamChannels(payload.clubId, payload.teamId, payload.ageGroup ?? null)
      await this.ensureClubChannels(payload.clubId)
    } catch (error) {
      this.logger.warn(`channel provisioning failed for team ${payload.teamId}: ${String(error)}`)
    }
  }

  /**
   * Idempotent provisioning. Safe to call from team / club bootstrap or on
   * first access. Reads the existing seed rows once and only writes the
   * missing or drifted ones (kind/visibility corrections still propagate).
   */
  async ensureTeamChannels(
    clubId: string,
    teamId: string,
    ageGroup?: string | null,
  ): Promise<void> {
    // Parents channels only make sense for youth teams. Existing adult-team
    // PARENTS rows are left untouched (history is kept) but none are created.
    const cached = this.provisionedTeams.get(teamId)
    if (ageGroup === undefined && cached !== undefined) return
    let resolvedAgeGroup = ageGroup
    if (resolvedAgeGroup === undefined) {
      const team = await this.prisma.team.findUnique({
        where: { id: teamId },
        select: { ageGroup: true },
      })
      resolvedAgeGroup = team?.ageGroup ?? null
    }
    const youth = isYouthTeam(resolvedAgeGroup)
    if (cached === youth) return

    const seeds = TEAM_CHANNEL_SEEDS.filter((seed) => seed.kind !== 'PARENTS' || youth)
    const existing = await this.prisma.channel.findMany({
      where: { clubId, teamId, slug: { in: seeds.map((seed) => seed.slug) } },
      select: { id: true, slug: true, kind: true, visibility: true },
    })
    const bySlug = new Map((existing ?? []).map((row) => [row.slug, row]))
    for (const seed of seeds) {
      const row = bySlug.get(seed.slug)
      if (!row) {
        try {
          await this.prisma.channel.create({
            data: {
              clubId,
              teamId,
              slug: seed.slug,
              kind: seed.kind,
              name: seed.name,
              visibility: seed.visibility,
            },
          })
        } catch (error) {
          // A concurrent first access created it; the unique key converges.
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
            throw error
          }
        }
        continue
      }
    }
    this.provisionedTeams.set(teamId, youth)
  }

  async ensureClubChannels(clubId: string): Promise<void> {
    if (this.provisionedClubs.has(clubId)) return
    if (CLUB_CHANNEL_SEEDS.length === 0) {
      this.provisionedClubs.add(clubId)
      return
    }
    // Club channels have teamId = null, which Prisma cannot address in a
    // composite upsert key: resolve by a nullable-safe lookup instead.
    const existing = await this.prisma.channel.findMany({
      where: { clubId, teamId: null, slug: { in: CLUB_CHANNEL_SEEDS.map((seed) => seed.slug) } },
      select: { id: true, slug: true, kind: true, visibility: true },
    })
    const bySlug = new Map((existing ?? []).map((row) => [row.slug, row]))
    for (const seed of CLUB_CHANNEL_SEEDS) {
      const row = bySlug.get(seed.slug)
      if (row) continue
      try {
        await this.prisma.channel.create({
          data: {
            clubId,
            teamId: null,
            slug: seed.slug,
            kind: seed.kind,
            name: seed.name,
            visibility: seed.visibility,
          },
        })
      } catch (error) {
        // Two first-access requests can race; the other one created it.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
          throw error
        }
      }
    }
    this.provisionedClubs.add(clubId)
  }

  /**
   * Manager-gated provisioning entrypoint for the team-creation flow.
   * Verifies the caller is a club manager (OWNER/ADMIN/COACH) of the
   * team's club before seeding channels — without this, any authenticated
   * user could provision channels for an arbitrary teamId.
   */
  async provisionTeamChannels(userId: string, teamId: string): Promise<{ provisioned: number }> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { clubId: true },
    })
    if (!team) return { provisioned: 0 }

    const membership = await this.prisma.membership.findFirst({
      where: { userId, clubId: team.clubId },
      select: { role: true },
    })
    if (
      !membership ||
      (membership.role !== 'OWNER' && membership.role !== 'ADMIN' && membership.role !== 'COACH')
    ) {
      throw new ForbiddenException('Only club admins or coaches can provision channels')
    }

    await this.ensureTeamChannels(team.clubId, teamId)
    await this.ensureClubChannels(team.clubId)
    return { provisioned: TEAM_CHANNEL_SEEDS.length + CLUB_CHANNEL_SEEDS.length }
  }

  /**
   * Returns club-level channels (teamId IS NULL) visible to the requesting
   * user. Called by AnnounceSheet when no teamId is available (admin home).
   */
  async listClubChannelsForUser(userId: string, clubId: string): Promise<SharedChannel[]> {
    const [membership, activeTeamAccess] = await Promise.all([
      this.prisma.membership.findFirst({
        where: { userId, clubId },
        select: { role: true },
      }),
      this.prisma.teamAccess.findMany({
        where: { userId, clubId, ...activeTeamAccessWhere() },
        select: { role: true },
      }),
    ])
    if (!membership) throw new ForbiddenException('Not a club member')

    await this.ensureClubChannels(clubId)

    const channels = await this.prisma.channel.findMany({
      where: { clubId, teamId: null, kind: { not: 'CUSTOM' } },
      include: CHANNEL_ROW_INCLUDE,
      orderBy: { kind: 'asc' },
    })

    const access = { membership, activeTeamAccess }
    const granted = await this.grantedSet(userId, channels.map((c) => c.id))
    const visible = channels.filter((channel) =>
      granted.has(channel.id) || this.userMayRead(channel.visibility as ChannelVisibility, access),
    )
    const decorated = await this.decorate(userId, visible as ChannelRow[], (c) =>
      this.userMayWrite(c, access, granted.has(c.id)),
    )
    return decorated.map(stripDecoration)
  }

  async listAnnouncements(
    userId: string,
    clubId: string,
    limit: number,
  ): Promise<Array<{ id: string; title: string; body: string; createdAt: string }>> {
    const [membership, teamAccess] = await Promise.all([
      this.prisma.membership.findFirst({ where: { userId, clubId }, select: { role: true } }),
      this.prisma.teamAccess.findMany({
        // Trial access does not open a team's announcements.
        where: { userId, clubId, phase: { not: 'TRIAL' }, ...activeTeamAccessWhere() },
        select: { teamId: true },
      }),
    ])
    if (!membership) throw new ForbiddenException('Not a club member')
    const teamIds = teamAccess.map((row) => row.teamId)

    const messages = await this.prisma.message.findMany({
      where: {
        clubId,
        deletedAt: null,
        messageType: 'TEXT',
        channel: {
          kind: 'ANNOUNCEMENTS',
          archivedAt: null,
          // Not from a chat the caller was removed from.
          NOT: { members: { some: { userId, removed: true } } },
          OR: [{ teamId: null }, ...(teamIds.length ? [{ teamId: { in: teamIds } }] : [])],
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, content: true, createdAt: true },
    })

    return messages.map((m) => {
      const [title, ...rest] = m.content.split(/\n\n+/)
      return {
        id: m.id,
        title: title.trim(),
        body: rest.join('\n\n').trim(),
        createdAt: m.createdAt.toISOString(),
      }
    })
  }

  async listForUser(userId: string, teamId: string): Promise<SharedChannel[]> {
    const access = await this.teamsService.assertReadableAccess(userId, teamId)
    const decorated = await this.listDecoratedForTeam(userId, teamId, access)
    return decorated.map(stripDecoration)
  }

  /**
   * listForUser with the caller's mute state and raw last-message fields.
   * Adult-team PARENTS channels are hidden while empty (they are no longer
   * seeded, but older rows exist).
   */
  private async listDecoratedForTeam(
    userId: string,
    teamId: string,
    access: AccessCtx & { team: { clubId: string; ageGroup?: string | null } },
  ): Promise<DecoratedChannel[]> {
    const ageGroup = access.team.ageGroup ?? null
    await this.ensureTeamChannels(access.team.clubId, teamId, ageGroup)
    await this.ensureClubChannels(access.team.clubId)

    const channels = (await this.prisma.channel.findMany({
      where: {
        OR: [{ teamId }, { clubId: access.team.clubId, teamId: null }],
      },
      include: CHANNEL_ROW_INCLUDE,
      orderBy: [{ teamId: 'desc' }, { kind: 'asc' }],
    })) as ChannelRow[]

    // CUSTOM channels are scoped to their explicit ChannelMember set — load
    // this user's memberships so a CUSTOM channel only appears for its members,
    // not for anyone in the team's role-derived audience. (For default
    // channels a ChannelMember row only carries a mute preference.)
    const customMemberOf = await this.customMembershipSet(
      userId,
      channels.filter((c) => c.kind === 'CUSTOM').map((c) => c.id),
    )

    const youth = isYouthTeam(ageGroup)
    const granted = await this.grantedSet(
      userId,
      channels.filter((c) => c.kind !== 'CUSTOM').map((c) => c.id),
    )
    const visible = channels.filter((c) => {
      if (c.kind === 'CUSTOM') {
        // Club-level CUSTOM groups (teamId null) are listed by the inbox, not
        // per team; team-scoped CUSTOM groups belong to this team.
        return c.teamId === teamId && customMemberOf.has(c.id)
      }
      if (c.kind === 'PARENTS' && c.teamId && !youth && (c.messages?.length ?? 0) === 0) {
        return false
      }
      return granted.has(c.id) || this.userMayRead(c.visibility as ChannelVisibility, access)
    })

    return this.decorate(userId, visible, (c) =>
      c.kind === 'CUSTOM'
        ? customMemberOf.has(c.id)
        : this.userMayWrite(c, access, granted.has(c.id)),
    )
  }

  /**
   * Every channel the caller can read across all their teams in the club,
   * plus club-level channels and the CUSTOM groups they belong to. Used by the
   * chat inbox. Club-level ANNOUNCEMENTS is omitted while empty (the team
   * announcements channel and club news already cover it).
   *
   * Chat revamp (H4): one pass over the club instead of a full access check +
   * provisioning + decorate per team. Access is derived from the rows loaded
   * up front (club membership, active TeamAccess, guardian links); provisioning
   * is cached per process; the result is decorated with one unread query.
   */
  async listInboxChannels(userId: string, clubId: string): Promise<DecoratedChannel[]> {
    const [membership, teamRows, guardianRows] = await Promise.all([
      this.prisma.membership.findFirst({ where: { userId, clubId }, select: { role: true } }),
      this.prisma.teamAccess.findMany({
        where: { userId, clubId, ...activeTeamAccessWhere() },
        select: { teamId: true, role: true, phase: true },
      }),
      this.prisma.guardianRelationship.findMany({
        where: { parentUserId: userId, clubId, teamId: { not: null } },
        select: { teamId: true, playerUserId: true },
      }),
    ])
    if (!membership) throw new ForbiddenException('Not a club member')

    // A guardian reads the team while the linked child is actually on it
    // (mirrors TeamsService.assertReadableAccess).
    const linkedPlayerIds = Array.from(
      new Set((guardianRows ?? []).map((r) => r.playerUserId).filter((id): id is string => !!id)),
    )
    // As assertReadableAccess: the child must also be a club member (a
    // child's trial without membership does not open the team to a parent).
    const childMembers = linkedPlayerIds.length > 0
      ? new Set(((await this.prisma.membership.findMany({
          where: { clubId, userId: { in: linkedPlayerIds } },
          select: { userId: true },
        })) ?? []).map((row) => row.userId))
      : new Set<string>()
    const childAccess =
      linkedPlayerIds.length > 0
        ? ((await this.prisma.teamAccess.findMany({
            where: { userId: { in: linkedPlayerIds }, clubId, ...activeTeamAccessWhere() },
            select: { userId: true, teamId: true },
          })) ?? []).filter((row) => childMembers.has(row.userId))
        : []
    // As assertReadableAccess: a link to a team with no child named, or any
    // team a linked child (a club member) is actively on, loans included.
    const guardianTeamIds = [
      ...(guardianRows ?? []).filter((r) => !!r.teamId && !r.playerUserId).map((r) => r.teamId as string),
      ...(childAccess ?? []).map((r) => r.teamId),
    ]
    const standInTeamIds = ((await this.prisma.actingSession.findMany({
      where: { actorUserId: userId, endedAt: null, expiresAt: { gt: new Date() }, clubId, role: 'COACH' },
      select: { teamId: true },
    })) ?? []).map((row) => row.teamId).filter((id): id is string => Boolean(id))

    // A transfer-market trial alone does not open a team's chats.
    const trialOnlyTeams = Array.from(new Set((teamRows ?? []).map((row) => row.teamId))).filter((teamId) =>
      (teamRows ?? []).filter((row) => row.teamId === teamId).every((row) => row.phase === 'TRIAL'))
    const wechselTeams = new Set(trialOnlyTeams.length
      ? ((await this.prisma.trialInvite.findMany({
          where: { teamId: { in: trialOnlyTeams }, status: { in: TRIAL_ACCESS_STATUSES }, freeAgentProfile: { userId } },
          select: { teamId: true },
        })) ?? []).map((row) => row.teamId)
      : [])
    const accessByTeam = new Map<string, Array<{ role: string }>>()
    for (const row of (teamRows ?? []).filter((r) => !wechselTeams.has(r.teamId))) {
      const list = accessByTeam.get(row.teamId) ?? []
      list.push({ role: row.role as string })
      accessByTeam.set(row.teamId, list)
    }
    // Club owners and admins run every team, roster row or not: list them all.
    const clubAdmin = membership.role === 'OWNER' || membership.role === 'ADMIN'
    const allClubTeamIds = clubAdmin
      ? ((await this.prisma.team.findMany({ where: { clubId }, select: { id: true } })) ?? []).map((t) => t.id)
      : []
    const teamIds = Array.from(new Set([
      ...accessByTeam.keys(), ...guardianTeamIds, ...standInTeamIds, ...allClubTeamIds,
    ]))
    const clubManager = ['OWNER', 'ADMIN', 'COACH'].includes(membership.role as string)
    const readableTeam = (teamId: string) => teamIds.includes(teamId) || clubManager

    const teams =
      teamIds.length > 0
        ? await this.prisma.team.findMany({
            where: { id: { in: teamIds }, clubId },
            select: { id: true, ageGroup: true },
          })
        : []
    for (const team of teams ?? []) {
      await this.ensureTeamChannels(clubId, team.id, team.ageGroup ?? null)
    }
    await this.ensureClubChannels(clubId)
    const youthByTeam = new Map((teams ?? []).map((t) => [t.id, isYouthTeam(t.ageGroup)]))

    const channels = (await this.prisma.channel.findMany({
      where: {
        clubId,
        OR: [
          ...(teamIds.length > 0
            ? [{ teamId: { in: teamIds }, kind: { not: 'CUSTOM' as const } }]
            : []),
          { teamId: null, kind: { not: 'CUSTOM' as const } },
          { kind: 'CUSTOM' as const, members: { some: { userId } } },
          { kind: { not: 'CUSTOM' as const }, members: { some: { userId, granted: true, removed: false } } },
        ],
      },
      include: CHANNEL_ROW_INCLUDE,
      orderBy: [{ teamId: 'desc' }, { kind: 'asc' }],
    })) as ChannelRow[]
    const granted = await this.grantedSet(
      userId,
      (channels ?? []).filter((c) => c.kind !== 'CUSTOM').map((c) => c.id),
    )

    const clubAccess: AccessCtx = { membership, activeTeamAccess: teamRows ?? [] }
    const teamAccess = (teamId: string): AccessCtx => ({
      membership,
      activeTeamAccess: accessByTeam.get(teamId) ?? [],
    })
    const writable = new Map<string, boolean>()
    const visible: ChannelRow[] = []
    for (const c of channels ?? []) {
      if (c.kind === 'CUSTOM') {
        // H3: group membership alone is not enough; the caller must still
        // read the group's team (legacy club-wide groups: club membership).
        if (c.teamId && !readableTeam(c.teamId)) continue
        visible.push(c)
        writable.set(c.id, true)
        continue
      }
      // A grant on a team chat only counts while the caller can read the team.
      const isGranted = granted.has(c.id) && (!c.teamId || readableTeam(c.teamId))
      if (c.teamId) {
        const access = teamAccess(c.teamId)
        if (c.kind === 'PARENTS' && !youthByTeam.get(c.teamId) && (c.messages?.length ?? 0) === 0) {
          continue
        }
        if (!isGranted && !(readableTeam(c.teamId) && this.userMayRead(c.visibility as ChannelVisibility, access))) continue
        visible.push(c)
        writable.set(c.id, this.userMayWrite(c, access, isGranted))
        continue
      }
      if (c.kind === 'ANNOUNCEMENTS' && (c.messages?.length ?? 0) === 0) continue
      if (!isGranted && !this.userMayRead(c.visibility as ChannelVisibility, clubAccess)) continue
      visible.push(c)
      writable.set(c.id, this.userMayWrite(c, clubAccess, isGranted))
    }

    return this.decorate(userId, visible, (c) => writable.get(c.id) ?? false)
  }

  /** Preset chats the caller was added to by hand (and not removed from). */
  private async grantedSet(userId: string, channelIds: string[]): Promise<Set<string>> {
    if (channelIds.length === 0) return new Set()
    const rows = await this.prisma.channelMember.findMany({
      where: { userId, channelId: { in: channelIds }, granted: true, removed: false },
      select: { channelId: true },
    })
    return new Set((rows ?? []).map((row) => row.channelId))
  }

  private async customMembershipSet(userId: string, channelIds: string[]): Promise<Set<string>> {
    if (channelIds.length === 0) return new Set()
    const rows = await this.prisma.channelMember.findMany({
      where: { userId, channelId: { in: channelIds } },
      select: { channelId: true },
    })
    return new Set(rows.map((r) => r.channelId))
  }

  /**
   * Attach unread count, last message and the caller's mute state. Unread =
   * messages in the channel without a receipt for the caller, not sent by
   * them, and posted after the caller joined (M2): a new member does not
   * inherit a channel's whole history as unread.
   */
  private async decorate(
    userId: string,
    channels: ChannelRow[],
    canWriteFor: (channel: ChannelRow) => boolean,
  ): Promise<DecoratedChannel[]> {
    const channelIds = channels.map((c) => c.id)
    const unreadByChannel = new Map<string, number>()
    const muteByChannel = new Map<string, { muted: boolean; mutedUntil: Date | null }>()
    const removedChannels = new Set<string>()
    const suspendedChannels = new Set<string>()
    if (channelIds.length > 0) {
      const joinedAt = await this.joinedAtByChannel(userId, channels)
      const sinceRows = channels.map(
        (c) => Prisma.sql`(${c.id}::text, ${(joinedAt.get(c.id) ?? EPOCH).toISOString()}::timestamp)`,
      )
      const [counts, muteRows] = await Promise.all([
        this.prisma.$queryRaw<Array<{ channelId: string; count: number }>>`
          SELECT m."channelId", COUNT(*)::int AS count
           FROM "Message" m
           JOIN (VALUES ${Prisma.join(sinceRows)}) AS s("channelId", "since")
             ON s."channelId" = m."channelId"
           LEFT JOIN "MessageReadReceipt" r
             ON r."messageId" = m."id" AND r."userId" = ${userId}
           WHERE m."deletedAt" IS NULL
             AND m."createdAt" > s."since"
             AND (m."senderId" IS NULL OR m."senderId" <> ${userId})
             AND r."id" IS NULL
           GROUP BY m."channelId"
        `,
        this.prisma.channelMember.findMany({
          where: { userId, channelId: { in: channelIds } },
          select: { channelId: true, muted: true, mutedUntil: true, removed: true, postingSuspended: true },
        }),
      ])
      for (const row of counts ?? []) unreadByChannel.set(row.channelId, Number(row.count))
      for (const row of muteRows ?? []) {
        if (row.removed) removedChannels.add(row.channelId)
        if (row.postingSuspended) suspendedChannels.add(row.channelId)
        muteByChannel.set(row.channelId, {
          muted: !!row.muted,
          mutedUntil: row.mutedUntil ?? null,
        })
      }
    }

    const now = new Date()
    return channels.filter((c) => !c.archivedAt && !removedChannels.has(c.id)).map((c) => {
      const last = c.messages?.[0]
      const mute = muteByChannel.get(c.id)
      const muted = isMuteActive(mute ?? null, now)
      return {
        id: c.id,
        clubId: c.clubId,
        teamId: c.teamId,
        slug: c.slug,
        kind: c.kind as ChannelKind,
        name: c.name,
        description: c.description,
        visibility: c.visibility as ChannelVisibility,
        archivedAt: c.archivedAt?.toISOString() ?? null,
        canWrite: !c.archivedAt && !suspendedChannels.has(c.id) && canWriteFor(c),
        unreadCount: unreadByChannel.get(c.id) ?? 0,
        lastMessage: last
          ? {
              id: last.id,
              senderName: last.sender?.name ?? null,
              contentPreview: previewFor(last.content, last.messageType),
              messageType: last.messageType as MessageType,
              createdAt: last.createdAt.toISOString(),
            }
          : null,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
        teamName: c.team ? c.team.displayName || c.team.name : null,
        muted,
        mutedUntil: muted && mute?.mutedUntil ? mute.mutedUntil.toISOString() : null,
        lastMessageRaw: last
          ? {
              senderId: last.senderId ?? null,
              senderName: last.sender?.name ?? null,
              content: last.content ?? '',
              type: last.messageType as MessageType,
              createdAt: last.createdAt.toISOString(),
            }
          : null,
      } as DecoratedChannel
    })
  }

  /**
   * When the caller joined each channel's audience (M2):
   *  - CUSTOM group: their ChannelMember row.
   *  - team channel: their earliest active TeamAccess or guardian link on the
   *    team, else (club managers reading every team) their club membership.
   *  - club channel: their club membership.
   * The read-receipt join still applies on top (lastRead watermark).
   */
  private async joinedAtByChannel(
    userId: string,
    channels: Array<{ id: string; clubId: string; teamId: string | null; kind: string }>,
  ): Promise<Map<string, Date>> {
    const clubIds = Array.from(new Set(channels.map((c) => c.clubId)))
    const teamIds = Array.from(
      new Set(channels.map((c) => c.teamId).filter((id): id is string => !!id)),
    )
    const customIds = channels.filter((c) => c.kind === 'CUSTOM').map((c) => c.id)
    const presetIds = channels.filter((c) => c.kind !== 'CUSTOM').map((c) => c.id)
    const [memberships, accessRows, guardianRows, memberRows] = await Promise.all([
      this.prisma.membership.findMany({
        where: { userId, clubId: { in: clubIds } },
        select: { clubId: true, createdAt: true },
      }),
      teamIds.length > 0
        ? this.prisma.teamAccess.findMany({
            where: { userId, teamId: { in: teamIds }, ...activeTeamAccessWhere() },
            select: { teamId: true, createdAt: true },
          })
        : Promise.resolve([] as Array<{ teamId: string; createdAt: Date }>),
      teamIds.length > 0
        ? this.prisma.guardianRelationship.findMany({
            where: { parentUserId: userId, teamId: { in: teamIds } },
            select: { teamId: true, createdAt: true },
          })
        : Promise.resolve([] as Array<{ teamId: string | null; createdAt: Date }>),
      channels.length > 0
        ? this.prisma.channelMember.findMany({
            where: {
              userId,
              OR: [
                { channelId: { in: customIds } },
                // Added to a preset chat by hand: unread counts from then.
                { channelId: { in: presetIds }, granted: true },
              ],
            },
            select: { channelId: true, createdAt: true },
          })
        : Promise.resolve([] as Array<{ channelId: string; createdAt: Date }>),
    ])
    const clubJoined = new Map((memberships ?? []).map((m) => [m.clubId, m.createdAt]))
    const teamJoined = new Map<string, Date>()
    for (const row of [...(accessRows ?? []), ...(guardianRows ?? [])]) {
      if (!row.teamId || !row.createdAt) continue
      const current = teamJoined.get(row.teamId)
      if (!current || row.createdAt < current) teamJoined.set(row.teamId, row.createdAt)
    }
    const memberJoined = new Map((memberRows ?? []).map((m) => [m.channelId, m.createdAt]))

    const out = new Map<string, Date>()
    for (const c of channels) {
      const joined =
        memberJoined.get(c.id) ??
        (c.teamId ? teamJoined.get(c.teamId) : undefined) ??
        clubJoined.get(c.clubId)
      if (joined) out.set(c.id, joined)
    }
    return out
  }

  /**
   * Create a custom group ("Neue Gruppe") with its members in one go.
   *
   * The group lives on a team. The creator must be staff of that team (club
   * OWNER/ADMIN or its head/assistant coach; a club-level COACH role alone is
   * not enough). Members must belong to that team (active TeamAccess or a
   * guardian link) or be club OWNER/ADMIN. The group must pass the
   * safeguarding rule (B1, see group-safeguarding.ts). Channel + ChannelMember
   * rows are written in one transaction so a partial write can't orphan an
   * invisible group.
   */
  async createCustomChannel(
    userId: string,
    input: {
      clubId: string
      name: string
      description?: string
      teamId?: string
      memberIds?: string[]
    },
  ): Promise<SharedChannel> {
    if (!input.teamId) {
      throw new BadRequestException('A group needs a team')
    }
    const team = await this.prisma.team.findUnique({
      where: { id: input.teamId },
      select: { clubId: true },
    })
    // Validate that the supplied teamId actually belongs to this club so a
    // caller with OWNER role in club A can't attach a channel to team B.
    if (!team || team.clubId !== input.clubId) {
      throw new ForbiddenException('Team does not belong to this club')
    }

    const [membership, callerTeamAccess] = await Promise.all([
      this.prisma.membership.findFirst({
        where: { userId, clubId: input.clubId },
        select: { role: true },
      }),
      this.prisma.teamAccess.findMany({
        where: { userId, teamId: input.teamId, ...activeTeamAccessWhere() },
        select: { role: true },
      }),
    ])
    if (!membership) {
      throw new ForbiddenException('Not a club member')
    }
    if (!this.isTeamStaff({ membership, activeTeamAccess: callerTeamAccess ?? [] })) {
      throw new ForbiddenException('Only club admins or coaches of this team can create groups')
    }

    const memberIds = Array.from(
      new Set([userId, ...(input.memberIds ?? []).filter((id) => id && id !== userId)]),
    )
    if (memberIds.length < 2) {
      throw new BadRequestException('A group needs at least one other member')
    }
    await this.assertEligibleGroupMembers(
      input.clubId,
      input.teamId,
      memberIds.filter((id) => id !== userId),
    )
    await this.assertGroupSafeguarding(input.clubId, input.teamId, memberIds)

    const slug = slugify(input.name)
    const teamId = input.teamId
    const channel = await this.prisma.$transaction(async (tx) => {
      const created = await tx.channel.create({
        data: {
          clubId: input.clubId,
          teamId,
          slug: `group-${slug}-${Date.now().toString(36)}`,
          kind: 'CUSTOM',
          name: input.name.trim(),
          description: input.description?.trim() || null,
          visibility: 'MEMBERS',
        },
      })
      await tx.channelMember.createMany({
        data: memberIds.map((memberId) => ({ channelId: created.id, userId: memberId })),
        skipDuplicates: true,
      })
      return created
    })

    // Live-subscribe every member's open sockets so the group appears and
    // receives messages without a reconnect.
    for (const memberId of memberIds) {
      this.eventEmitter.emit('channel.member.added', {
        userId: memberId,
        teamId: channel.teamId,
        channelId: channel.id,
      })
    }

    return {
      id: channel.id,
      clubId: channel.clubId,
      teamId: channel.teamId,
      slug: channel.slug,
      kind: channel.kind as ChannelKind,
      name: channel.name,
      description: channel.description,
      visibility: channel.visibility as ChannelVisibility,
      canWrite: true,
      unreadCount: 0,
      lastMessage: null,
      createdAt: channel.createdAt.toISOString(),
      updatedAt: channel.updatedAt.toISOString(),
    }
  }

  /**
   * Group members must be reachable through the channel's team: an active
   * TeamAccess on it, a guardian link to it, or a club OWNER/ADMIN
   * membership. A club-level COACH is only eligible for teams they are on.
   */
  private async assertEligibleGroupMembers(
    clubId: string,
    teamId: string,
    userIds: string[],
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    if (userIds.length === 0) return
    const memberships = await db.membership.findMany({
      where: { clubId, userId: { in: userIds } },
      select: { userId: true, role: true },
    })
    const membershipRole = new Map(
      (memberships ?? []).map((m) => [m.userId, m.role as string]),
    )
    // Only people who can open the team's chats (a transfer-market trial
    // alone cannot), by the same rule as the team access check.
    const onTeam = await this.teamReadableIds(clubId, teamId, userIds)
    for (const id of userIds) {
      const role = membershipRole.get(id)
      if (!role) throw new BadRequestException('User is not a member of this club')
      const isClubAdmin = role === 'OWNER' || role === 'ADMIN'
      if (!isClubAdmin && !onTeam.has(id)) {
        throw new BadRequestException('User is not on this team')
      }
    }
  }

  /**
   * B1: load what the safeguarding rule needs for `memberIds` (the complete
   * resulting member set) and throw its code when the group would not be safe.
   * Staff of the team = club OWNER/ADMIN, the team's head/assistant coaches,
   * and Betreuer (club SUPPORT_STAFF / TEAM_COORDINATOR who are on the team).
   */
  private async assertGroupSafeguarding(
    clubId: string,
    teamId: string | null,
    memberIds: string[],
    failureCode?: string,
    db: Prisma.TransactionClient = this.prisma,
    inactiveSupervisorIds: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const ids = Array.from(new Set(memberIds))
    if (ids.length < 2) return
    const [users, memberships, teamRows, guardianLinks, consents] = await Promise.all([
      db.user.findMany({
        where: { id: { in: ids }, deletedAt: null },
        select: { id: true, dateOfBirth: true, managedById: true, adultConfirmedAt: true },
      }),
      db.membership.findMany({
        where: { clubId, userId: { in: ids } },
        select: { userId: true, role: true, operationalRoles: true },
      }),
      teamId
        ? db.teamAccess.findMany({
            // A trial row never makes someone a supervisor of the team.
            where: { teamId, userId: { in: ids }, phase: { not: 'TRIAL' }, ...activeTeamAccessWhere() },
            select: { userId: true, role: true },
          })
        : Promise.resolve([] as Array<{ userId: string; role: string }>),
      db.guardianRelationship.findMany({
        where: { clubId, parentUserId: { in: ids }, playerUserId: { in: ids } },
        select: { parentUserId: true, playerUserId: true },
      }),
      db.parentalConsent.findMany({
        where: {
          clubId,
          status: 'APPROVED',
          guardianUserId: { in: ids },
          playerUserId: { in: ids },
        },
        select: { guardianUserId: true, playerUserId: true },
      }),
    ])
    const teamRolesByUser = new Map<string, string[]>()
    for (const row of teamRows ?? []) {
      teamRolesByUser.set(row.userId, [...(teamRolesByUser.get(row.userId) ?? []), row.role])
    }
    const staffIds = new Set<string>()
    for (const m of memberships ?? []) {
      const teamRoles = teamRolesByUser.get(m.userId) ?? []
      const operational = (m.operationalRoles ?? []) as string[]
      const isBetreuer =
        teamRoles.length > 0 &&
        (operational.includes('SUPPORT_STAFF') || operational.includes('TEAM_COORDINATOR'))
      if (
        m.role === 'OWNER' ||
        m.role === 'ADMIN' ||
        teamRoles.some((r) => r === 'HEAD_COACH' || r === 'ASSISTANT_COACH') ||
        isBetreuer
      ) {
        staffIds.add(m.userId)
      }
    }
    const guardianPairs = new Set<string>()
    for (const g of guardianLinks ?? []) {
      if (g.playerUserId) guardianPairs.add(`${g.parentUserId}:${g.playerUserId}`)
    }
    for (const c of consents ?? []) {
      if (c.guardianUserId) guardianPairs.add(`${c.guardianUserId}:${c.playerUserId}`)
    }
    const decision = evaluateGroupSafeguarding(ids, {
      users: users ?? [],
      staffIds,
      guardianPairs,
      inactiveSupervisorIds,
    })
    if (!decision.ok) throw new BadRequestException(failureCode ?? decision.code)
  }

  /** Under-16 or unverified age (the safeguarding rule treats both as minors). */
  private async isMinorOrUnknown(userId: string, db: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, dateOfBirth: true, managedById: true, adultConfirmedAt: true },
    })
    return !isKnownAdult(user ?? undefined)
  }

  /**
   * Single authorization decision for a channel, independent of whatever
   * team the client happens to have selected:
   *  - CUSTOM: an explicit ChannelMember row plus club membership.
   *  - team channel: readable team access + channel visibility.
   *  - club channel: club membership + visibility over all the caller's teams.
   * A ChannelMember row on a non-CUSTOM channel can restrict access or store
   * mute preferences, but never grants access.
   */
  async getChannelAccess(userId: string, channelId: string): Promise<ChannelAccessResult> {
    const result = await this.getBaseChannelAccess(userId, channelId)
    if (!result.canRead) return result
    const restriction = await this.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId } },
      select: { removed: true, postingSuspended: true },
    })
    return {
      ...result,
      canRead: !restriction?.removed,
      canWrite: result.canWrite && !result.channel.archivedAt && !restriction?.removed && !restriction?.postingSuspended,
      postingSuspended: restriction?.postingSuspended ?? false,
      isManager: result.isManager && !restriction?.removed && !restriction?.postingSuspended,
      canRun: Boolean(result.canRun) && !restriction?.removed && !restriction?.postingSuspended,
    }
  }

  /** Eligibility before chat restrictions; never use this to serve chat content. */
  private async getBaseChannelAccess(userId: string, channelId: string): Promise<ChannelAccessResult> {
    const channel = await this.prisma.channel.findUnique({ where: { id: channelId } })
    if (!channel) throw new NotFoundException('Channel not found')
    const base: ChannelAccessResult = {
      channel: channel as unknown as ChannelAccessResult['channel'],
      canRead: false,
      canWrite: false,
      access: { membership: null, activeTeamAccess: [] },
      isManager: false,
    }
    if (channel.archivedAt) return base

    if (channel.kind === 'CUSTOM') {
      const [member, membership] = await Promise.all([
        this.prisma.channelMember.findUnique({
          where: { channelId_userId: { channelId, userId } },
          select: { id: true },
        }),
        this.prisma.membership.findFirst({
          where: { userId, clubId: channel.clubId },
          select: { role: true },
        }),
      ])
      if (!member || !membership) return base
      // H3: a group on a team is only readable while the caller can still
      // read that team (TeamAccess ended → the group closes too, even before
      // the stale ChannelMember row is purged).
      let access: AccessCtx = { membership, activeTeamAccess: [] }
      if (channel.teamId) {
        try {
          const teamAccess = await this.teamsService.assertReadableAccess(userId, channel.teamId)
          access = { membership, activeTeamAccess: teamAccess.activeTeamAccess ?? [] }
        } catch {
          return base
        }
      }
      return {
        ...base,
        access,
        canRead: true,
        canWrite: true,
        isManager: this.isTeamStaff(access),
        canRun: this.isTeamStaff(access),
      }
    }

    if (channel.teamId) {
      let access: AccessCtx
      try {
        access = await this.teamsService.assertReadableAccess(userId, channel.teamId)
      } catch {
        return base
      }
      const grant = await this.grantFor(userId, channelId)
      const roleRead = this.userMayRead(channel.visibility as ChannelVisibility, access)
      const canRead = Boolean(grant) || roleRead
      return {
        ...base,
        access,
        canRead,
        canWrite:
          canRead &&
          this.userMayWrite(channel, access, Boolean(grant)),
        isManager: this.isCoach(access) || this.isAdmin(access),
        canRun: this.isTeamStaff(access),
      }
    }

    const [membership, activeTeamAccess] = await Promise.all([
      this.prisma.membership.findFirst({
        where: { userId, clubId: channel.clubId },
        select: { role: true },
      }),
      this.prisma.teamAccess.findMany({
        where: { userId, clubId: channel.clubId, ...activeTeamAccessWhere() },
        select: { role: true },
      }),
    ])
    if (!membership) return base
    const access: AccessCtx = { membership, activeTeamAccess: activeTeamAccess ?? [] }
    const grant = await this.grantFor(userId, channelId)
    const roleRead = this.userMayRead(channel.visibility as ChannelVisibility, access)
    const canRead = Boolean(grant) || roleRead
    return {
      ...base,
      access,
      canRead,
      canWrite:
        canRead &&
        this.userMayWrite(channel, access, Boolean(grant)),
      isManager: this.isAdmin(access),
      canRun: this.isAdmin(access),
    }
  }

  /** A live hand-added membership of a preset chat, with when it started. */
  private async grantFor(userId: string, channelId: string): Promise<{ createdAt: Date } | null> {
    const row = await this.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId } },
      select: { granted: true, removed: true, createdAt: true },
    })
    return row?.granted && !row.removed ? { createdAt: row.createdAt } : null
  }

  /**
   * The group safeguarding rule over a preset chat's resulting audience:
   * no minors without an active supervisor (suspended staff do not count).
   */
  private async assertPresetSafeguarding(
    clubId: string,
    channel: ChannelAccessResult['channel'],
    tx: Prisma.TransactionClient,
    change: { plus?: string[]; without?: string; suspend?: string },
  ): Promise<void> {
    const readers = new Set(await this.readersFor(channel))
    if (channel.teamId) {
      // Club managers open every team's chats without being on the roster;
      // they are part of the audience the rule must see.
      const roles = channel.visibility === 'ADMINS_ONLY' ? ['OWNER', 'ADMIN'] : ['OWNER', 'ADMIN', 'COACH']
      const [managers, removedRows] = await Promise.all([
        tx.membership.findMany({
          where: { clubId, role: { in: roles as never } },
          select: { userId: true },
        }),
        tx.channelMember.findMany({
          where: { channelId: channel.id, removed: true },
          select: { userId: true },
        }),
      ])
      const removed = new Set((removedRows ?? []).map((row) => row.userId))
      for (const row of managers ?? []) if (!removed.has(row.userId)) readers.add(row.userId)
    }
    const suspended = await tx.channelMember.findMany({
      where: { channelId: channel.id, postingSuspended: true, removed: false },
      select: { userId: true },
    })
    const inactiveBefore = new Set((suspended ?? []).map((row) => row.userId))
    const cannotPost = new Set<string>()
    // In a read-only chat (announcements, club news) only those who can post
    // can supervise: everyone else counts as neither staff nor guardian.
    if (channel.kind === 'ANNOUNCEMENTS' || channel.kind === 'CLUB_NEWS') {
      const everyone = Array.from(new Set([...readers, ...(change.plus ?? [])]))
      const [admins, coaches] = await Promise.all([
        tx.membership.findMany({
          where: { clubId, userId: { in: everyone }, role: { in: ['OWNER', 'ADMIN'] as never } },
          select: { userId: true },
        }),
        channel.kind === 'ANNOUNCEMENTS' && channel.teamId
          ? tx.teamAccess.findMany({
              where: {
                teamId: channel.teamId, userId: { in: everyone }, phase: { not: 'TRIAL' },
                role: { in: ['HEAD_COACH', 'ASSISTANT_COACH'] as never }, ...activeTeamAccessWhere(),
              },
              select: { userId: true },
            })
          : Promise.resolve([] as Array<{ userId: string }>),
      ])
      const posters = new Set([...(admins ?? []), ...(coaches ?? [])].map((row) => row.userId))
      for (const id of everyone) if (!posters.has(id)) { inactiveBefore.add(id); cannotPost.add(id) }
    }
    const before = Array.from(readers)

    const after = new Set(readers)
    for (const id of change.plus ?? []) after.add(id)
    if (change.without) after.delete(change.without)
    const inactive = new Set(inactiveBefore)
    // People being brought back supervise again (unless they cannot post);
    // a new suspension does not.
    for (const id of change.plus ?? []) {
      if (!cannotPost.has(id) && (suspended ?? []).some((row) => row.userId === id)) inactive.delete(id)
    }
    if (change.suspend) inactive.add(change.suspend)
    const code = change.without || change.suspend ? 'GROUP_REMOVE_BREAKS_SAFEGUARD' : undefined

    // Bringing in anyone under 16 or of unknown age: the result must be safe.
    let addsMinor = false
    for (const id of change.plus ?? []) {
      if (!readers.has(id) && (await this.isMinorOrUnknown(id, tx))) addsMinor = true
    }
    if (addsMinor) {
      await this.assertGroupSafeguarding(clubId, channel.teamId, Array.from(after), code, tx, inactive)
      return
    }
    // Otherwise refuse only a change that makes a safe chat unsafe, so a chat
    // that is already short of adults can still be tidied up.
    try {
      await this.assertGroupSafeguarding(clubId, channel.teamId, before, undefined, tx, inactiveBefore)
    } catch {
      return
    }
    await this.assertGroupSafeguarding(clubId, channel.teamId, Array.from(after), code, tx, inactive)
  }

  /**
   * Who among `userIds` can open this team's chats, in bulk, by the same rule
   * as TeamsService.assertReadableAccess: full team access; a member trial
   * (club member, no transfer-market invite); a club manager; or a guardian
   * whose linked child is on the team. A transfer-market trial alone never
   * opens team chats.
   */
  private async teamReadableIds(clubId: string, teamId: string, userIds: string[]): Promise<Set<string>> {
    const ids = Array.from(new Set(userIds))
    if (ids.length === 0) return new Set()
    const [access, memberships, invites, guardians] = await Promise.all([
      this.prisma.teamAccess.findMany({
        where: { teamId, userId: { in: ids }, ...activeTeamAccessWhere() },
        select: { userId: true, phase: true },
      }),
      this.prisma.membership.findMany({
        where: { clubId, userId: { in: ids } },
        select: { userId: true, role: true },
      }),
      this.prisma.trialInvite.findMany({
        where: { teamId, status: { in: TRIAL_ACCESS_STATUSES }, freeAgentProfile: { userId: { in: ids } } },
        select: { freeAgentProfile: { select: { userId: true } } },
      }),
      this.prisma.guardianRelationship.findMany({
        where: { clubId, parentUserId: { in: ids } },
        select: { parentUserId: true, playerUserId: true, teamId: true },
      }),
    ])
    const member = new Map((memberships ?? []).map((row) => [row.userId, row.role as string]))
    const wechsel = new Set((invites ?? []).map((row) => row.freeAgentProfile?.userId).filter(Boolean) as string[])
    const out = new Set<string>()
    for (const row of access ?? []) {
      if (row.phase !== 'TRIAL') out.add(row.userId)
      else if (member.has(row.userId) && !wechsel.has(row.userId)) out.add(row.userId)
    }
    for (const [userId, role] of member) {
      if (['OWNER', 'ADMIN', 'COACH'].includes(role)) out.add(userId)
    }
    // A running stand-in coach session for this team (club members only).
    const standIns = await this.prisma.actingSession.findMany({
      where: {
        actorUserId: { in: Array.from(member.keys()) },
        endedAt: null,
        expiresAt: { gt: new Date() },
        teamId,
        clubId,
        role: 'COACH',
      },
      select: { actorUserId: true },
    })
    for (const row of standIns ?? []) out.add(row.actorUserId)
    // Guardians, exactly as assertReadableAccess: a link to this team with no
    // child named, or a linked child with active access here who is a club
    // member (a child's trial without membership does not open the team).
    const childIds = Array.from(new Set((guardians ?? [])
      .map((row) => row.playerUserId).filter((id): id is string => Boolean(id))))
    let qualifyingChildren = new Set<string>()
    if (childIds.length) {
      const [childAccess, childMembers] = await Promise.all([
        this.prisma.teamAccess.findMany({
          where: { teamId, userId: { in: childIds }, ...activeTeamAccessWhere() },
          select: { userId: true },
        }),
        this.prisma.membership.findMany({
          where: { clubId, userId: { in: childIds } },
          select: { userId: true },
        }),
      ])
      const members = new Set((childMembers ?? []).map((row) => row.userId))
      qualifyingChildren = new Set((childAccess ?? []).map((row) => row.userId).filter((id) => members.has(id)))
    }
    for (const row of guardians ?? []) {
      if (row.playerUserId ? qualifyingChildren.has(row.playerUserId) : row.teamId === teamId) {
        out.add(row.parentUserId)
      }
    }
    return out
  }

  /** Whether a manager context (reloaded under the member lock) runs this chat. */
  private runsChannel(channel: { kind: string; teamId: string | null }, actor: AccessCtx): boolean {
    if (channel.kind === 'CUSTOM' || channel.teamId) return this.isTeamStaff(actor)
    return this.isAdmin(actor)
  }

  async assertReadableChannel(userId: string, channelId: string): Promise<ChannelAccessResult> {
    const result = await this.getChannelAccess(userId, channelId)
    if (!result.canRead) throw new ForbiddenException('You cannot view this channel')
    return result
  }

  private async assertClubChannel(userId: string, clubId: string, channelId: string) {
    const result = await this.assertReadableChannel(userId, channelId)
    if (result.channel.clubId !== clubId) throw new NotFoundException('Channel not found')
    return result
  }

  /** Channel header / info screen. */
  async getChannelDetail(
    userId: string,
    clubId: string,
    channelId: string,
  ): Promise<ChatChannelDetail> {
    const result = await this.assertClubChannel(userId, clubId, channelId)
    const row = (await this.prisma.channel.findUnique({
      where: { id: channelId },
      include: CHANNEL_ROW_INCLUDE,
    })) as ChannelRow | null
    if (!row) throw new NotFoundException('Channel not found')
    const [decorated] = await this.decorate(userId, [row], () => result.canWrite)
    const memberCount =
      row.kind === 'CUSTOM'
        ? await this.prisma.channelMember.count({ where: { channelId, removed: false } })
        : (await this.listReadersForChannel(channelId)).length
    const { lastMessageRaw: _raw, ...rest } = decorated
    void _raw
    return {
      ...rest,
      memberCount,
      // Managers run every chat: rename, delete, add and remove people.
      canManageMembers: !row.archivedAt && Boolean(result.canRun),
      canModerateMembers: !row.archivedAt && result.isManager && this.isAdmin(result.access),
      canClose: !row.archivedAt && Boolean(result.canRun),
    }
  }

  /** Mark every message in a readable channel read for the caller. */
  async markChannelReadForUser(
    userId: string,
    clubId: string,
    channelId: string,
  ): Promise<{ marked: number }> {
    await this.assertClubChannel(userId, clubId, channelId)
    return this.markChannelRead(userId, channelId)
  }

  /**
   * Seed a read receipt for every message in the channel the user didn't
   * send and hasn't read — exactly inverting the unread count in decorate().
   * Scoped by channelId only (club-level channel messages carry the posting
   * user's teamId). Caller MUST authorize channel read access first.
   */
  async markChannelRead(userId: string, channelId: string): Promise<{ marked: number }> {
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO "MessageReadReceipt" ("id", "messageId", "userId", "readAt")
      SELECT gen_random_uuid()::text, m."id", ${userId}, NOW()
       FROM "Message" m
       LEFT JOIN "MessageReadReceipt" r
         ON r."messageId" = m."id" AND r."userId" = ${userId}
       WHERE m."channelId" = ${channelId}
         AND m."deletedAt" IS NULL
         AND (m."senderId" IS NULL OR m."senderId" <> ${userId})
         AND r."id" IS NULL
       ON CONFLICT ("messageId", "userId") DO NOTHING
    `
    return { marked: typeof inserted === 'number' ? inserted : 0 }
  }

  /**
   * Mute / unmute a channel for the caller. For default channels the
   * ChannelMember row is created as a pure preference carrier (it grants
   * nothing); for CUSTOM groups the caller's existing membership row is
   * updated — never created, so muting can't be used to join a group.
   */
  async setChannelMute(
    userId: string,
    clubId: string,
    channelId: string,
    input: { muted: boolean; mutedUntil?: string | null },
  ): Promise<{ muted: boolean; mutedUntil: string | null }> {
    const result = await this.assertClubChannel(userId, clubId, channelId)
    const mutedUntil = input.muted && input.mutedUntil ? new Date(input.mutedUntil) : null
    const data = { muted: input.muted, mutedUntil }
    if (result.channel.kind === 'CUSTOM') {
      await this.prisma.channelMember.update({
        where: { channelId_userId: { channelId, userId } },
        data,
      })
    } else {
      await this.prisma.channelMember.upsert({
        where: { channelId_userId: { channelId, userId } },
        create: { channelId, userId, ...data },
        update: data,
      })
    }
    return { muted: input.muted, mutedUntil: mutedUntil ? mutedUntil.toISOString() : null }
  }

  /**
   * Channel-scoped member list (works for club-level channels too).
   * CUSTOM: the actual members; managers also get the channel team's
   * candidate roster (isMember=false) for the add picker. Default channels:
   * the role-derived audience. Emails only for managers.
   */
  async listChannelMembers(
    userId: string,
    clubId: string,
    channelId: string,
  ): Promise<ChatChannelMember[]> {
    const result = await this.assertClubChannel(userId, clubId, channelId)
    const { channel, isManager } = result

    if (channel.kind === 'CUSTOM') {
      const rows = await this.prisma.channelMember.findMany({
        where: { channelId },
        select: {
          userId: true,
          user: { select: { name: true, email: true, avatarUrl: true } },
        },
        orderBy: { createdAt: 'asc' },
      })
      const memberIds = new Set(rows.map((r) => r.userId))
      const roleByUser = await this.roleLabels(channel.clubId, channel.teamId, [...memberIds])
      const members: ChatChannelMember[] = rows.map((r) => ({
        userId: r.userId,
        name: r.user?.name ?? 'Unknown',
        email: isManager ? r.user?.email ?? null : null,
        avatarUrl: r.user?.avatarUrl ?? null,
        role: roleByUser.get(r.userId) ?? 'PLAYER',
        isMember: true,
      }))
      if (!isManager || !channel.teamId) return this.withMemberModeration(userId, result, members)
      const roster = await this.teamRoster(channel.teamId, channel.clubId)
      for (const candidate of roster) {
        if (memberIds.has(candidate.userId)) continue
        members.push({
          userId: candidate.userId,
          name: candidate.name,
          email: candidate.email,
          avatarUrl: candidate.avatarUrl,
          role: candidate.role,
          isMember: false,
        })
      }
      return this.withMemberModeration(userId, result, members)
    }

    // The people who run the chat see removed members too, to add them back.
    const runs = Boolean(result.canRun)
    const readerIds = await this.readersFor(channel, runs)
    const removedIds = runs
      ? new Set(
          ((await this.prisma.channelMember.findMany({
            where: { channelId, removed: true },
            select: { userId: true },
          })) ?? []).map((row) => row.userId),
        )
      : new Set<string>()
    const [users, roleByUser] = await Promise.all([
      readerIds.length > 0
        ? this.prisma.user.findMany({
            where: { id: { in: readerIds }, deletedAt: null },
            select: { id: true, name: true, email: true, avatarUrl: true },
            orderBy: { name: 'asc' },
          })
        : Promise.resolve([] as Array<{ id: string; name: string | null; email: string | null; avatarUrl: string | null }>),
      this.roleLabels(channel.clubId, channel.teamId, readerIds),
    ])
    const members: ChatChannelMember[] = users.map((u) => ({
      userId: u.id,
      name: u.name ?? 'Unknown',
      email: runs ? u.email ?? null : null,
      avatarUrl: u.avatarUrl ?? null,
      role: roleByUser.get(u.id) ?? 'PLAYER',
      isMember: !removedIds.has(u.id),
    }))
    if (runs) {
      // Who could be added: the team for a team chat, the club for a club chat.
      const inList = new Set(members.map((m) => m.userId))
      let pool = channel.teamId
        ? await this.teamRoster(channel.teamId, channel.clubId)
        : await this.clubRoster(channel.clubId)
      if (channel.teamId) {
        // Offer only people who can actually be added (not transfer-market trialists).
        const readable = await this.teamReadableIds(channel.clubId, channel.teamId, pool.map((p) => p.userId))
        pool = pool.filter((p) => readable.has(p.userId))
      }
      for (const candidate of pool) {
        if (inList.has(candidate.userId)) continue
        members.push({
          userId: candidate.userId,
          name: candidate.name,
          email: candidate.email,
          avatarUrl: candidate.avatarUrl,
          role: candidate.role,
          isMember: false,
        })
      }
    }
    return this.withMemberModeration(userId, result, members)
  }

  private async clubRoster(clubId: string): Promise<
    Array<{ userId: string; name: string; email: string | null; avatarUrl: string | null; role: string }>
  > {
    const rows = await this.prisma.membership.findMany({
      where: { clubId, user: { deletedAt: null } },
      select: { userId: true, role: true, user: { select: { name: true, email: true, avatarUrl: true } } },
      orderBy: { createdAt: 'asc' },
      take: 500,
    })
    return (rows ?? []).map((row) => ({
      userId: row.userId,
      name: row.user?.name ?? 'Unknown',
      email: row.user?.email ?? null,
      avatarUrl: row.user?.avatarUrl ?? null,
      role: row.role as string,
    }))
  }

  private async withMemberModeration(
    actorId: string,
    result: ChannelAccessResult,
    members: ChatChannelMember[],
  ): Promise<ChatChannelMember[]> {
    const ids = members.map((member) => member.userId)
    const [restrictions, memberships] = await Promise.all([
      this.prisma.channelMember.findMany({
        where: { channelId: result.channel.id, userId: { in: ids } },
        select: { userId: true, removed: true, postingSuspended: true },
      }),
      this.prisma.membership.findMany({
        where: { clubId: result.channel.clubId, userId: { in: ids } },
        select: { userId: true, role: true },
      }),
    ])
    const byUser = new Map((restrictions ?? []).map((row) => [row.userId, row]))
    const roles = new Map((memberships ?? []).map((row) => [row.userId, row.role]))
    const actorRole = result.access.membership?.role
    const canModerate = result.isManager && this.isAdmin(result.access)
    const presetManager = Boolean(result.canRun) && result.channel.kind !== 'CUSTOM'
    return members.filter((member) => canModerate || presetManager || !byUser.get(member.userId)?.removed).map((member) => {
      const restriction = byUser.get(member.userId)
      return {
        ...member,
        isMember: member.isMember && !restriction?.removed,
        moderationStatus: restriction?.removed ? 'removed' : restriction?.postingSuspended ? 'suspended' : 'active',
        canModerate: canModerate && (member.isMember || !!restriction?.removed) &&
          this.mayModerateTarget(actorId, actorRole, member.userId, roles.get(member.userId)),
      }
    })
  }

  private mayModerateTarget(actorId: string, actorRole: string | undefined, targetId: string, targetRole: string | undefined): boolean {
    return actorId !== targetId && !!targetRole && targetRole !== 'OWNER' &&
      (actorRole === 'OWNER' || (actorRole === 'ADMIN' && targetRole !== 'ADMIN'))
  }

  /** Same room locks as lockChannelMembers, for someone acting on themselves. */
  private async lockForSelf(
    tx: Prisma.TransactionClient,
    channelId: string,
    clubId: string,
    userId: string,
  ): Promise<AccessCtx> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner:${clubId}`}))`
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel-members:${channelId}`}))`
    await this.assertChannelOpen(tx, channelId)
    const membership = await tx.membership.findFirst({ where: { userId, clubId }, select: { role: true } })
    return { membership, activeTeamAccess: [] }
  }

  /** Serialize safety decisions and membership writes for each room. */
  private async lockChannelMembers(
    tx: Prisma.TransactionClient,
    channelId: string,
    clubId: string,
    actorId: string,
    requireMember: boolean,
    allowArchived = false,
  ): Promise<AccessCtx> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner:${clubId}`}))`
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel-members:${channelId}`}))`
    // Authorization may have completed before another manager removed or
    // suspended this actor. Recheck room access after acquiring the lock.
    const actor = await tx.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId: actorId } },
      select: { removed: true, postingSuspended: true },
    })
    if ((requireMember && !actor) || actor?.removed || actor?.postingSuspended) {
      throw new ForbiddenException('You cannot manage this channel')
    }
    if (!allowArchived) await this.assertChannelOpen(tx, channelId)
    const channel = await tx.channel.findUnique({ where: { id: channelId }, select: { teamId: true } })
    const membership = await tx.membership.findFirst({ where: { userId: actorId, clubId }, select: { role: true } })
    if (!membership) throw new ForbiddenException('You cannot manage this channel')
    const activeTeamAccess = await tx.teamAccess.findMany({
      where: { clubId, userId: actorId, ...(channel?.teamId ? { teamId: channel.teamId } : {}), ...activeTeamAccessWhere() },
      select: { role: true },
    })
    return { membership, activeTeamAccess }
  }

  private async assertChannelOpen(tx: Prisma.TransactionClient, channelId: string): Promise<void> {
    const channel = await tx.channel.findUnique({ where: { id: channelId }, select: { archivedAt: true } })
    if (!channel) throw new NotFoundException('Channel not found')
    if (channel.archivedAt) throw new ForbiddenException('This group is closed')
  }

  /** Keep publication atomic with closing a room. Caller still checks access. */
  async withOpenChannel<T>(
    channelId: string | null | undefined,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
    actor?: { userId: string; interaction?: boolean; requireManager?: boolean; allowSuspended?: boolean },
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      if (channelId) {
        const channel = await tx.channel.findUnique({ where: { id: channelId } })
        if (!channel) throw new NotFoundException('Channel not found')
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`owner:${channel.clubId}`}))`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel-members:${channelId}`}))`
        await this.assertChannelOpen(tx, channelId)
        if (actor) {
          const member = await tx.channelMember.findUnique({
            where: { channelId_userId: { channelId, userId: actor.userId } },
            select: { removed: true, postingSuspended: true, granted: true },
          })
          if ((channel.kind === 'CUSTOM' && !member) || member?.removed ||
            (member?.postingSuspended && !actor.allowSuspended)) {
            throw new ForbiddenException('You cannot post to this channel')
          }
          const membership = await tx.membership.findFirst({
            where: { clubId: channel.clubId, userId: actor.userId }, select: { role: true },
          })
          const activeTeamAccess = await tx.teamAccess.findMany({
            where: { clubId: channel.clubId, userId: actor.userId,
              ...(channel.teamId ? { teamId: channel.teamId } : {}), ...activeTeamAccessWhere() },
            select: { role: true },
          })
          if (channel.teamId) {
            // Reuse the authoritative team rules with transaction-bound reads:
            // ordinary membership alone does not grant access to every team.
            await this.teamsService.assertReadableAccess(actor.userId, channel.teamId, {}, tx)
          }
          const access = { membership, activeTeamAccess }
          const manager = channel.kind === 'CUSTOM' ? this.isTeamStaff(access)
            : channel.teamId ? this.isCoach(access) || this.isAdmin(access) : this.isAdmin(access)
          const granted = channel.kind !== 'CUSTOM' && Boolean(member?.granted)
          if (!membership || !(granted || this.userMayRead(channel.visibility as ChannelVisibility, access)) ||
            (actor.requireManager && !manager) ||
            (!actor.interaction && !this.userMayWrite(channel, access, granted))) {
            throw new ForbiddenException('You cannot post to this channel')
          }
        }
      }
      return write(tx)
    })
  }

  async closeChannel(userId: string, clubId: string, channelId: string): Promise<{ archivedAt: string }> {
    const access = await this.assertClubChannel(userId, clubId, channelId)
    if (!access.canRun) throw new ForbiddenException('Only the people who run this chat can delete it')
    const custom = access.channel.kind === 'CUSTOM'
    const result = await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockChannelMembers(tx, channelId, clubId, userId, custom, true)
      if (!this.runsChannel(access.channel, actor)) throw new ForbiddenException('Only the people who run this chat can delete it')
      const channel = await tx.channel.findUnique({ where: { id: channelId } })
      if (!channel || channel.clubId !== clubId) {
        throw new NotFoundException('Channel not found')
      }
      if (channel.archivedAt) return { archivedAt: channel.archivedAt, changed: false }
      const archivedAt = new Date()
      await tx.channel.update({ where: { id: channelId }, data: { archivedAt } })
      await tx.auditLog.create({ data: {
        clubId, type: 'CHAT_GROUP_CLOSED', actorType: 'user', actorId: userId,
        summary: 'Private group closed', metadata: { channelId },
      } })
      return { archivedAt, changed: true }
    })
    if (result.changed) {
      this.eventEmitter.emit('channel.closed', { channelId, clubId, teamId: access.channel.teamId })
    }
    return { archivedAt: result.archivedAt.toISOString() }
  }

  /**
   * New teams have no announcements chat. The first time team staff post an
   * announcement it is created, unless the club deleted it, which stays final.
   */
  async ensureAnnouncementsChannel(
    userId: string,
    scope: { teamId: string } | { clubId: string },
  ): Promise<{ id: string }> {
    let clubId: string
    let teamId: string | null
    if ('teamId' in scope) {
      const access = await this.teamsService.assertReadableAccess(userId, scope.teamId)
      if (!this.isTeamStaff(access)) {
        throw new ForbiddenException('Only the team staff can post announcements')
      }
      clubId = access.team.clubId
      teamId = scope.teamId
    } else {
      const membership = await this.prisma.membership.findFirst({
        where: { userId, clubId: scope.clubId }, select: { role: true },
      })
      if (!membership || !['OWNER', 'ADMIN'].includes(membership.role as string)) {
        throw new ForbiddenException('Only club admins can post club announcements')
      }
      clubId = scope.clubId
      teamId = null
    }
    // One announcements chat per team (or club): serialize first posts, since
    // the unique index does not cover a NULL team.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`announcements:${clubId}:${teamId ?? 'club'}`}))`
      const existing = await tx.channel.findFirst({
        where: { clubId, teamId, kind: 'ANNOUNCEMENTS' },
        select: { id: true, archivedAt: true },
        orderBy: { createdAt: 'asc' },
      })
      if (existing && !existing.archivedAt) return { id: existing.id }
      if (existing) {
        // An empty announcements chat (as the one-time clean-up hid) comes back
        // when someone posts an announcement. One with history that a club
        // deleted stays deleted, so nothing old reappears.
        const hasHistory = await tx.message.findFirst({ where: { channelId: existing.id }, select: { id: true } })
        if (hasHistory) throw new BadRequestException('The announcements chat was deleted')
        await tx.channel.update({ where: { id: existing.id }, data: { archivedAt: null } })
        return { id: existing.id }
      }
      return tx.channel.create({
        data: {
          clubId,
          teamId,
          slug: 'announcements',
          kind: 'ANNOUNCEMENTS',
          name: 'Announcements',
          visibility: 'MEMBERS',
        },
        select: { id: true },
      })
    })
  }

  /** Rename a chat or change its description. Same people as who may delete it. */
  async updateChannelDetails(
    userId: string,
    clubId: string,
    channelId: string,
    input: UpdateChannelDetailsInput,
  ): Promise<ChatChannelDetail> {
    const access = await this.assertClubChannel(userId, clubId, channelId)
    if (!access.canRun) throw new ForbiddenException('Only the people who run this chat can rename it')
    await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockChannelMembers(tx, channelId, clubId, userId, access.channel.kind === 'CUSTOM')
      if (!this.runsChannel(access.channel, actor)) {
        throw new ForbiddenException('Only the people who run this chat can rename it')
      }
      await tx.channel.update({
        where: { id: channelId },
        data: {
          name: input.name,
          ...(input.description !== undefined ? { description: input.description || null } : {}),
        },
      })
      await tx.auditLog.create({ data: {
        clubId, type: 'CHAT_RENAMED', actorType: 'user', actorId: userId,
        summary: 'Chat renamed', metadata: { channelId, name: input.name },
      } })
    })
    return this.getChannelDetail(userId, clubId, channelId)
  }

  async moderateChannelMember(
    userId: string,
    clubId: string,
    channelId: string,
    targetUserId: string,
    action: ModerateChannelMemberInput['action'],
  ): Promise<{ status: 'active' | 'suspended' | 'removed' }> {
    const result = await this.assertClubChannel(userId, clubId, channelId)
    if (!result.isManager || !this.isAdmin(result.access)) {
      throw new ForbiddenException('Only club admins can moderate chat access')
    }
    const target = await this.getBaseChannelAccess(targetUserId, channelId)
    if (!target.canRead) throw new NotFoundException('Channel member not found')
    if (!this.mayModerateTarget(userId, result.access.membership?.role, targetUserId, target.access.membership?.role)) {
      throw new ForbiddenException('You cannot moderate this member')
    }
    await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockChannelMembers(tx, channelId, clubId, userId, result.channel.kind === 'CUSTOM')
      const currentTarget = await tx.membership.findFirst({ where: { userId: targetUserId, clubId }, select: { role: true } })
      if (!this.isAdmin(actor) || !this.mayModerateTarget(userId, actor.membership?.role, targetUserId, currentTarget?.role)) {
        throw new ForbiddenException('You cannot moderate this member')
      }
      if (result.channel.kind === 'CUSTOM') {
        const targetMember = await tx.channelMember.findUnique({
          where: { channelId_userId: { channelId, userId: targetUserId } },
          select: { userId: true },
        })
        if (!targetMember) throw new NotFoundException('Channel member not found')
        const current = await tx.channelMember.findMany({
          where: { channelId, removed: false },
          select: { userId: true, postingSuspended: true },
        })
        const remaining = current.filter((member) => member.userId !== targetUserId)
        const resulting = action === 'remove' ? remaining : [
          ...remaining, { userId: targetUserId, postingSuspended: action === 'suspend' },
        ]
        // A suspended member still reads the room, but cannot supervise it.
        // Removing a minor cannot weaken the existing safety guarantee.
        if (action !== 'remove' || !(await this.isMinorOrUnknown(targetUserId, tx))) {
          await this.assertGroupSafeguarding(clubId, result.channel.teamId,
            resulting.map((member) => member.userId), 'GROUP_REMOVE_BREAKS_SAFEGUARD', tx,
            new Set(resulting.filter((member) => member.postingSuspended).map((member) => member.userId)))
        }
      } else if (action === 'restore') {
        // Bringing someone back must leave the chat safe too.
        await this.assertPresetSafeguarding(clubId, result.channel, tx, { plus: [targetUserId] })
      } else if (action === 'suspend') {
        await this.assertPresetSafeguarding(clubId, result.channel, tx,
          { plus: [targetUserId], suspend: targetUserId })
      } else if (!(await this.isMinorOrUnknown(targetUserId, tx))) {
        await this.assertPresetSafeguarding(clubId, result.channel, tx, { without: targetUserId })
      }
      // Restore removes only restrictions, never base membership requirements.
      const current = await tx.channelMember.findUnique({
        where: { channelId_userId: { channelId, userId: targetUserId } },
        select: { removed: true },
      })
      // A suspension never lifts a removal another admin made meanwhile.
      const data = {
        removed: action === 'remove' || (action === 'suspend' && Boolean(current?.removed)),
        postingSuspended: action === 'suspend',
        adminLocked: action !== 'restore',
      }
      await tx.channelMember.upsert({
        where: { channelId_userId: { channelId, userId: targetUserId } },
        create: { channelId, userId: targetUserId, ...data }, update: data,
      })
      await tx.auditLog.create({ data: {
        clubId, type: 'CHAT_MEMBER_MODERATED', actorType: 'user', actorId: userId,
        summary: `Chat member ${action}`,
        metadata: { channelId, targetUserId, action },
      } })
    })
    this.eventEmitter.emit('realtime.access.changed', { userId: targetUserId })
    return { status: action === 'remove' ? 'removed' : action === 'suspend' ? 'suspended' : 'active' }
  }

  /** Prefer the team role (HEAD_COACH, PARENT…); fall back to club role. */
  private async roleLabels(
    clubId: string,
    teamId: string | null,
    userIds: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    if (userIds.length === 0) return out
    const [memberships, teamRows] = await Promise.all([
      this.prisma.membership.findMany({
        where: { clubId, userId: { in: userIds } },
        select: { userId: true, role: true },
      }),
      teamId
        ? this.prisma.teamAccess.findMany({
            where: { teamId, userId: { in: userIds }, ...activeTeamAccessWhere() },
            select: { userId: true, role: true },
          })
        : Promise.resolve([] as Array<{ userId: string; role: string }>),
    ])
    for (const m of memberships ?? []) out.set(m.userId, m.role as string)
    for (const r of teamRows ?? []) out.set(r.userId, r.role as string)
    return out
  }

  async addChannelMembers(
    userId: string,
    clubId: string,
    channelId: string,
    userIds: string[],
  ): Promise<{ added: number }> {
    const result = await this.assertClubChannel(userId, clubId, channelId)
    if (result.channel.kind !== 'CUSTOM') {
      return this.addPresetMembers(userId, clubId, result, userIds)
    }
    if (!result.isManager) throw new ForbiddenException('Only managers can add members')
    const teamId = result.channel.teamId
    if (!teamId) {
      throw new BadRequestException('Legacy club-wide groups cannot take new members')
    }
    const targets = Array.from(new Set(userIds.filter(Boolean)))
    const addedIds = await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockChannelMembers(tx, channelId, clubId, userId, true)
      if (!this.isTeamStaff(actor)) throw new ForbiddenException('Only managers can add members')
      await this.assertEligibleGroupMembers(clubId, teamId, targets, tx)
      const current = await tx.channelMember.findMany({
        where: { channelId },
        select: { userId: true, removed: true, postingSuspended: true },
      })
      if (current.some((member) => targets.includes(member.userId) &&
        (member.removed || member.postingSuspended))) {
        throw new ForbiddenException('An admin must restore moderated chat access first')
      }
      const existing = new Set(current.map((member) => member.userId))
      const additions = targets.filter((id) => !existing.has(id))
      const active = current.filter((member) => !member.removed)
      await this.assertGroupSafeguarding(clubId, teamId,
        [...active.map((member) => member.userId), ...additions], undefined, tx,
        new Set(active.filter((member) => member.postingSuspended).map((member) => member.userId)))
      if (additions.length) {
        // The lock makes this set exact. A conflicting external insertion must
        // roll back rather than publishing an event for an uninserted row.
        await tx.channelMember.createMany({
          data: additions.map((id) => ({ channelId, userId: id })),
        })
      }
      return additions
    })
    for (const id of addedIds) {
      this.eventEmitter.emit('channel.member.added', { userId: id, teamId, channelId })
    }
    return { added: addedIds.length }
  }

  /**
   * Preset chats (team, coaches, parents, club chats): the role-derived
   * audience stays automatic, and managers add anyone from the team (team
   * chat) or the club (club chat) on top. Adding someone who was removed
   * brings them back.
   */
  private async addPresetMembers(
    userId: string,
    clubId: string,
    result: ChannelAccessResult,
    userIds: string[],
  ): Promise<{ added: number }> {
    if (!result.canRun) throw new ForbiddenException('Only managers can add members')
    const channel = result.channel
    const targets = Array.from(new Set(userIds.filter(Boolean)))
    const added = await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockChannelMembers(tx, channel.id, clubId, userId, false)
      if (!this.runsChannel(channel, actor)) throw new ForbiddenException('Only managers can add members')
      if (channel.teamId) {
        await this.assertEligibleGroupMembers(clubId, channel.teamId, targets, tx)
      } else {
        const members = await tx.membership.findMany({
          where: { clubId, userId: { in: targets } },
          select: { userId: true },
        })
        if ((members ?? []).length !== targets.length) {
          throw new BadRequestException('User is not a member of this club')
        }
      }
      const readers = new Set(await this.readersFor(channel))
      const byRole = new Set(await this.roleReadersFor(channel))
      const rows = await tx.channelMember.findMany({
        where: { channelId: channel.id, userId: { in: targets } },
        select: { userId: true, removed: true, postingSuspended: true, adminLocked: true },
      })
      const rowBy = new Map(rows.map((row) => [row.userId, row]))
      // Someone an admin removed or suspended comes back only through an admin.
      if (!this.isAdmin(actor) && targets.some((id) => {
        const row = rowBy.get(id)
        return row?.adminLocked || row?.postingSuspended
      })) {
        throw new ForbiddenException('An admin must restore moderated chat access first')
      }
      const additions = targets.filter((id) => !readers.has(id) || rowBy.get(id)?.removed)
      // Same safety rule as private groups: no unsupervised minors.
      await this.assertPresetSafeguarding(clubId, channel, tx, { plus: additions })
      const changed: string[] = []
      for (const target of additions) {
        // Role-derived members only need their removal lifted; others are
        // granted access, and their history starts now.
        const granted = !byRole.has(target)
        await tx.channelMember.upsert({
          where: { channelId_userId: { channelId: channel.id, userId: target } },
          create: { channelId: channel.id, userId: target, granted, removed: false, postingSuspended: false },
          update: {
            granted, removed: false, postingSuspended: false, adminLocked: false,
            ...(granted ? { createdAt: new Date() } : {}),
          },
        })
        changed.push(target)
      }
      if (changed.length) {
        await tx.auditLog.create({ data: {
          clubId, type: 'CHAT_MEMBERS_ADDED', actorType: 'user', actorId: userId,
          summary: 'People added to a chat', metadata: { channelId: channel.id, userIds: changed },
        } })
      }
      return changed
    })
    for (const id of added) {
      this.eventEmitter.emit('channel.member.added', { userId: id, teamId: channel.teamId, channelId: channel.id })
      this.eventEmitter.emit('realtime.access.changed', { userId: id })
    }
    return { added: added.length }
  }

  /** Preset chats: managers remove anyone; anyone can leave. */
  private async removePresetMember(
    userId: string,
    clubId: string,
    result: ChannelAccessResult,
    targetUserId: string,
  ): Promise<{ removed: boolean }> {
    const channel = result.channel
    const self = userId === targetUserId
    if (!self && !result.canRun) throw new ForbiddenException('Only managers can remove members')
    await this.prisma.$transaction(async (tx) => {
      // Leaving needs no manager rights (a suspended member may still leave).
      const actor: AccessCtx = self
        ? await this.lockForSelf(tx, channel.id, clubId, userId)
        : await this.lockChannelMembers(tx, channel.id, clubId, userId, false)
      if (!self && !this.runsChannel(channel, actor)) throw new ForbiddenException('Only managers can remove members')
      // Leaving or removing someone must not leave minors unsupervised.
      if (!(await this.isMinorOrUnknown(targetUserId, tx))) {
        await this.assertPresetSafeguarding(clubId, channel, tx, { without: targetUserId })
      }
      if (!self) {
        const [actor, target] = await Promise.all([
          tx.membership.findFirst({ where: { userId, clubId }, select: { role: true } }),
          tx.membership.findFirst({ where: { userId: targetUserId, clubId }, select: { role: true } }),
        ])
        // The club owner stays; only the owner or an admin removes an admin.
        if (target?.role === 'OWNER' ||
          (target?.role === 'ADMIN' && !['OWNER', 'ADMIN'].includes(actor?.role ?? ''))) {
          throw new ForbiddenException('You cannot remove this member')
        }
      }
      const existing = await tx.channelMember.findUnique({
        where: { channelId_userId: { channelId: channel.id, userId: targetUserId } },
        select: { adminLocked: true },
      })
      // An admin's removal stays locked, whoever touches the row next.
      const adminLocked = Boolean(existing?.adminLocked) || (!self && this.isAdmin(actor))
      await tx.channelMember.upsert({
        where: { channelId_userId: { channelId: channel.id, userId: targetUserId } },
        create: { channelId: channel.id, userId: targetUserId, removed: true, adminLocked },
        update: { removed: true, granted: false, adminLocked },
      })
      await tx.auditLog.create({ data: {
        clubId, type: 'CHAT_MEMBER_REMOVED', actorType: 'user', actorId: userId,
        summary: self ? 'Left a chat' : 'Removed from a chat',
        metadata: { channelId: channel.id, targetUserId },
      } })
    })
    this.eventEmitter.emit('realtime.access.changed', { userId: targetUserId })
    return { removed: true }
  }

  async removeChannelMember(
    userId: string,
    clubId: string,
    channelId: string,
    targetUserId: string,
  ): Promise<{ removed: boolean }> {
    const result = await this.assertClubChannel(userId, clubId, channelId)
    if (result.channel.kind !== 'CUSTOM') {
      return this.removePresetMember(userId, clubId, result, targetUserId)
    }
    if (userId !== targetUserId && !result.isManager) {
      throw new ForbiddenException('Only managers can remove members')
    }
    await this.prisma.$transaction(async (tx) => {
      const actor = await this.lockChannelMembers(tx, channelId, clubId, userId, true)
      if (userId !== targetUserId && !this.isTeamStaff(actor)) throw new ForbiddenException('Only managers can remove members')
      const restriction = await tx.channelMember.findUnique({
        where: { channelId_userId: { channelId, userId: targetUserId } },
        select: { removed: true, postingSuspended: true },
      })
      if (restriction?.removed || restriction?.postingSuspended) {
        throw new ForbiddenException('An admin must restore moderated chat access first')
      }
      if (!(await this.isMinorOrUnknown(targetUserId, tx))) {
        const current = await tx.channelMember.findMany({
          where: { channelId, removed: false },
          select: { userId: true, postingSuspended: true },
        })
        const remaining = current.filter((member) => member.userId !== targetUserId)
        await this.assertGroupSafeguarding(clubId, result.channel.teamId,
          remaining.map((member) => member.userId), 'GROUP_REMOVE_BREAKS_SAFEGUARD', tx,
          new Set(remaining.filter((member) => member.postingSuspended).map((member) => member.userId)))
      }
      await tx.channelMember.deleteMany({ where: { channelId, userId: targetUserId } })
    })
    this.eventEmitter.emit('realtime.access.changed', { userId: targetUserId })
    return { removed: true }
  }

  /**
   * H3: when a user's access changes (club removal, TeamAccess ended, loan
   * expired, consent withdrawn), drop their CUSTOM group memberships on teams
   * they can no longer read. getChannelAccess already refuses them; this
   * keeps member lists and push fan-out honest.
   */
  @OnEvent('realtime.access.changed')
  async purgeStaleGroupMemberships(payload: { userId: string }): Promise<number> {
    try {
      const rows = await this.prisma.channelMember.findMany({
        where: { userId: payload.userId, channel: { kind: 'CUSTOM' } },
        select: { id: true, channel: { select: { clubId: true, teamId: true } } },
      })
      if (!rows || rows.length === 0) return 0
      const readable = new Map<string, boolean>()
      const stale: string[] = []
      for (const row of rows) {
        const key = row.channel.teamId ?? `club:${row.channel.clubId}`
        if (!readable.has(key)) {
          let ok = false
          if (row.channel.teamId) {
            try {
              await this.teamsService.assertReadableAccess(payload.userId, row.channel.teamId)
              ok = true
            } catch {
              ok = false
            }
          } else {
            ok = !!(await this.prisma.membership.findFirst({
              where: { userId: payload.userId, clubId: row.channel.clubId },
              select: { id: true },
            }))
          }
          readable.set(key, ok)
        }
        if (!readable.get(key)) stale.push(row.id)
      }
      if (stale.length === 0) return 0
      const deleted = await this.prisma.channelMember.deleteMany({ where: { id: { in: stale } } })
      return deleted?.count ?? stale.length
    } catch (error) {
      this.logger.warn(`group membership purge failed for ${payload.userId}: ${String(error)}`)
      return 0
    }
  }

  /**
   * Info screen media grid for a channel (Medien / Dateien / Links).
   */
  async listChannelMedia(
    userId: string,
    clubId: string,
    channelId: string,
    tab: ChatMediaTab,
  ): Promise<ChatMediaItem[]> {
    await this.assertClubChannel(userId, clubId, channelId)
    const rows = await this.prisma.message.findMany({
      where: {
        channelId,
        deletedAt: null,
        ...(chatMediaWhere(tab) as Prisma.MessageWhereInput),
      },
      select: {
        id: true,
        messageType: true,
        attachmentUrl: true,
        attachmentMeta: true,
        content: true,
        createdAt: true,
        sender: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: CHAT_MEDIA_PAGE,
    })
    return toChatMediaItems(rows ?? [], tab)
  }

  /**
   * REST path for posting a message to a channel. Used by home-screen
   * components (e.g. AnnounceSheet) that don't hold a Socket.io connection.
   * Socket clients in the Chat tab will see the message on their next poll /
   * history reload — the live socket emit path still handles real-time chat.
   */
  async postMessage(
    clubId: string,
    channelId: string,
    content: string,
    userId: string,
  ): Promise<{ id: string }> {
    const trimmed = content?.trim()
    if (!trimmed || trimmed.length > 4000) {
      throw new ForbiddenException('Invalid message content')
    }

    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
    })
    if (!channel || channel.clubId !== clubId) {
      throw new NotFoundException('Channel not found')
    }

    // Reuse existing write-auth logic (checks membership + channel visibility)
    await this.assertWritable(userId, channelId)

    // teamId is required on Message; club-level channels have teamId null —
    // for club-level channels look up any team in the club as the anchor,
    // or use a sentinel. Prisma schema requires teamId so we must provide one
    // from the channel row.
    if (!channel.teamId) {
      // Club-level channel: only club members can post (validated by assertWritable).
      // We need a teamId — use a placeholder from the club's first team.
      const firstTeam = await this.prisma.team.findFirst({
        where: { clubId },
        select: { id: true },
      })
      if (!firstTeam) throw new NotFoundException('No team found in club')
      const message = await this.withOpenChannel(channelId, (tx) => tx.message.create({
        data: {
          teamId: firstTeam.id,
          clubId,
          channelId,
          senderId: userId,
          content: trimmed,
          // H1: only an ANNOUNCEMENTS channel produces an announcement (and
          // its club-wide push); a club-news post is a normal message.
          isAnnouncement: channel.kind === 'ANNOUNCEMENTS',
        },
      }), { userId })
      this.eventEmitter.emit('channel.message.created', {
        message,
        channelId,
        clubId,
        teamId: null,
      })
      return { id: message.id }
    }

    const teamId = channel.teamId
    const message = await this.withOpenChannel(channelId, (tx) => tx.message.create({
      data: {
        teamId,
        clubId,
        channelId,
        senderId: userId,
        content: trimmed,
        isAnnouncement: channel.kind === 'ANNOUNCEMENTS',
      },
    }), { userId })
    this.eventEmitter.emit('channel.message.created', {
      message,
      channelId,
      clubId,
      teamId,
    })
    return { id: message.id }
  }

  /**
   * Posts a SYSTEM message to a team's ANNOUNCEMENTS channel.
   * Used for automated events like member join notifications.
   * Skips permission checks — callers are trusted internal services.
   */
  async postSystemMessage(clubId: string, teamId: string, content: string): Promise<void> {
    await this.ensureTeamChannels(clubId, teamId)

    // The announcements chat when the team has one, else the team chat
    // (new teams start without announcements; deleted chats stay deleted).
    const channel =
      (await this.prisma.channel.findFirst({
        where: { clubId, teamId, kind: 'ANNOUNCEMENTS', archivedAt: null },
      })) ??
      (await this.prisma.channel.findFirst({
        where: { clubId, teamId, kind: 'TEAM', archivedAt: null },
      }))
    if (!channel) return

    const message = await this.prisma.message.create({
      data: {
        clubId,
        teamId,
        channelId: channel.id,
        senderId: null,
        content: content.trim().slice(0, 200),
        messageType: 'SYSTEM',
        isAnnouncement: false,
      },
    })

    this.eventEmitter.emit('channel.message.created', {
      message,
      channelId: channel.id,
      clubId,
      teamId,
    })
  }

  /**
   * Channel info → members. Returns the channel's eligible team audience
   * (the candidate roster) each tagged `isMember`. Caller must be able to
   * READ the channel.
   *
   * For CUSTOM channels `isMember` = has a ChannelMember row (the explicit,
   * manager-managed set). For default channels every user in the visible
   * audience is a member (role-derived, auto-managed).
   */
  async listMembers(
    userId: string,
    teamId: string,
    channelId: string,
  ): Promise<
    Array<{
      userId: string
      name: string
      email: string | null
      avatarUrl: string | null
      role: string
      isMember: boolean
    }>
  > {
    await this.assertReadableChannel(userId, channelId)
    const channel = await this.prisma.channel.findFirst({
      where: { id: channelId, teamId },
      select: { id: true, kind: true, visibility: true, clubId: true },
    })
    if (!channel) throw new NotFoundException('Channel not found')

    // Caller must be able to read the channel.
    const restriction = await this.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId } },
      select: { removed: true },
    })
    if (restriction?.removed) throw new ForbiddenException('You cannot view this channel')
    const access = await this.teamsService.assertReadableAccess(userId, teamId)
    if (channel.kind === 'CUSTOM') {
      const callerMember = await this.prisma.channelMember.findUnique({
        where: { channelId_userId: { channelId, userId } },
        select: { id: true },
      })
      if (!callerMember) {
        throw new ForbiddenException('You cannot view this channel')
      }
    } else if (!this.userMayRead(channel.visibility as ChannelVisibility, access)) {
      throw new ForbiddenException('You cannot view this channel')
    }

    const roster = await this.teamRoster(teamId, channel.clubId)
    const isManager = this.isCoach(access) || this.isAdmin(access)

    if (channel.kind === 'CUSTOM') {
      const memberRows = await this.prisma.channelMember.findMany({
        where: { channelId },
        select: { userId: true },
      })
      const memberSet = new Set(memberRows.map((m) => m.userId))
      const withFlags = roster.map((r) => ({
        ...r,
        isMember: memberSet.has(r.userId),
      }))
      // Managers get the full candidate roster (for the add-member picker).
      // Regular members of a private group only see the actual members, and
      // never the team's email addresses (PII — a private subset must not let
      // a rank-and-file member enumerate every teammate's email).
      if (isManager) return withFlags
      return withFlags.filter((r) => r.isMember).map((r) => ({ ...r, email: null }))
    }

    // Default channels: membership is role-derived. Every user in the
    // visible audience is a member. Non-managers don't get email addresses.
    return roster.map((r) => ({
      ...r,
      email: isManager ? r.email : null,
      isMember: this.userMayRead(channel.visibility as ChannelVisibility, {
        membership: r.membershipRole ? { role: r.membershipRole } : null,
        activeTeamAccess: [{ role: r.role }],
      }),
    }))
  }

  /**
   * The candidate roster for a team: every active team member with their
   * user profile and club membership role. Source shared by member listing.
   */
  private async teamRoster(
    teamId: string,
    clubId: string,
  ): Promise<
    Array<{
      userId: string
      name: string
      email: string | null
      avatarUrl: string | null
      role: string
      membershipRole: string | null
    }>
  > {
    const teamMembers = await this.prisma.teamAccess.findMany({
      where: { teamId, ...activeTeamAccessWhere() },
      select: {
        userId: true,
        role: true,
        user: { select: { name: true, email: true, avatarUrl: true } },
      },
      orderBy: [{ createdAt: 'asc' }],
    })
    const userIds = Array.from(new Set(teamMembers.map((m) => m.userId)))
    const memberships =
      userIds.length > 0
        ? await this.prisma.membership.findMany({
            where: { userId: { in: userIds }, clubId },
            select: { userId: true, role: true },
          })
        : []
    const membershipByUser = new Map(memberships.map((m) => [m.userId, m.role]))

    // Dedupe by user — a user can hold multiple TeamAccess rows.
    const seen = new Set<string>()
    const roster: Array<{
      userId: string
      name: string
      email: string | null
      avatarUrl: string | null
      role: string
      membershipRole: string | null
    }> = []
    for (const m of teamMembers) {
      if (seen.has(m.userId)) continue
      seen.add(m.userId)
      roster.push({
        userId: m.userId,
        name: m.user?.name ?? 'Unknown',
        email: m.user?.email ?? null,
        avatarUrl: m.user?.avatarUrl ?? null,
        role: m.role,
        membershipRole: membershipByUser.get(m.userId) ?? null,
      })
    }
    return roster
  }

  async assertWritable(userId: string, channelId: string): Promise<void> {
    const result = await this.getChannelAccess(userId, channelId)
    if (!result.canWrite) throw new ForbiddenException('You cannot post to this channel')
  }

  /**
   * Resolve the userIds of every team member who is allowed to read
   * `channelId`. Used by chat fan-out (REST media post, push) so a
   * Coaches-only message doesn't push-notify parents/players.
   *
   * For MEMBERS-visibility channels this is every team member; for
   * COACHES_ONLY/PARENTS_ONLY/ADMINS_ONLY it filters by Membership role
   * and TeamAccess. With `excludeMuted`, readers with an active channel mute
   * are dropped (push fan-out); inbox updates use the full set.
   */
  async listChannelReaderIds(
    teamId: string,
    channelId: string,
    opts: { excludeMuted?: boolean } = {},
  ): Promise<string[]> {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { clubId: true },
    })
    if (!team) return []
    const channel = await this.prisma.channel.findFirst({
      where: {
        id: channelId,
        OR: [{ teamId }, { teamId: null, clubId: team.clubId }],
      },
      select: { id: true, visibility: true, kind: true, teamId: true, clubId: true, archivedAt: true },
    })
    if (!channel) return []
    const readers = await this.readersFor(channel)
    return opts.excludeMuted ? this.withoutMuted(channel.id, readers) : readers
  }

  /** Same as listChannelReaderIds, keyed by the channel alone. */
  async listReadersForChannel(
    channelId: string,
    opts: { excludeMuted?: boolean } = {},
  ): Promise<string[]> {
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { id: true, visibility: true, kind: true, teamId: true, clubId: true, archivedAt: true },
    })
    if (!channel) return []
    const readers = await this.readersFor(channel)
    return opts.excludeMuted ? this.withoutMuted(channel.id, readers) : readers
  }

  /** Drop users with an active mute on this channel. */
  async withoutMuted(channelId: string, userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return userIds
    const rows = await this.prisma.channelMember.findMany({
      where: { channelId, userId: { in: userIds }, muted: true },
      select: { userId: true, muted: true, mutedUntil: true },
    })
    const now = new Date()
    const muted = new Set(
      (rows ?? []).filter((r) => isMuteActive(r, now)).map((r) => r.userId),
    )
    return userIds.filter((id) => !muted.has(id))
  }

  private async readersFor(channel: {
    id: string
    visibility: string
    kind: string
    teamId: string | null
    clubId: string
    archivedAt?: Date | null
  }, includeRemoved = false): Promise<string[]> {
    if (channel.archivedAt) return []
    const readers = await this.baseReadersFor(channel)
    if (includeRemoved || readers.length === 0) return readers
    const restrictions = await this.prisma.channelMember.findMany({
      where: { channelId: channel.id, userId: { in: readers }, removed: true },
      select: { userId: true, removed: true },
    })
    const removed = new Set((restrictions ?? []).filter((row) => row.removed).map((row) => row.userId))
    return readers.filter((id) => !removed.has(id))
  }

  private async baseReadersFor(channel: {
    id: string
    visibility: string
    kind: string
    teamId: string | null
    clubId: string
  }): Promise<string[]> {
    const roleReaders = await this.roleReadersFor(channel)
    if ((channel.kind as ChannelKind) === 'CUSTOM') return roleReaders
    // People added to a preset chat by hand, while still club members.
    const grants = await this.prisma.channelMember.findMany({
      where: { channelId: channel.id, granted: true, removed: false },
      select: { userId: true },
    })
    const grantIds = (grants ?? []).map((row) => row.userId).filter((id) => !roleReaders.includes(id))
    if (grantIds.length === 0) return roleReaders
    const stillMembers = await this.prisma.membership.findMany({
      where: { clubId: channel.clubId, userId: { in: grantIds } },
      select: { userId: true, role: true },
    })
    let eligible = (stillMembers ?? []).map((row) => row.userId)
    if (channel.teamId && eligible.length > 0) {
      // A grant on a team chat lapses once the person can no longer open the team.
      const readable = await this.teamReadableIds(channel.clubId, channel.teamId, eligible)
      eligible = eligible.filter((id) => readable.has(id))
    }
    return [...roleReaders, ...eligible]
  }

  private async roleReadersFor(channel: {
    id: string
    visibility: string
    kind: string
    teamId: string | null
    clubId: string
  }): Promise<string[]> {
    // CUSTOM channels: readers are exactly the explicit ChannelMember set,
    // independent of team role. Fan-out (push) must not leak to the audience.
    if ((channel.kind as ChannelKind) === 'CUSTOM') {
      const members = await this.prisma.channelMember.findMany({
        where: { channelId: channel.id },
        select: { userId: true },
      })
      const ids = Array.from(new Set(members.map((m) => m.userId)))
      if (!channel.teamId || ids.length === 0) return ids
      const readable = await this.teamReadableIds(channel.clubId, channel.teamId, ids)
      return ids.filter((id) => readable.has(id))
    }

    const visibility = channel.visibility as ChannelVisibility

    const teamMembers = await this.prisma.teamAccess.findMany({
      where: channel.teamId
        ? { teamId: channel.teamId, ...activeTeamAccessWhere() }
        : { clubId: channel.clubId, ...activeTeamAccessWhere() },
      select: { userId: true, role: true, clubId: true, phase: true },
    })

    // Parents who reach the team through a guardian link, and stand-in
    // coaches: people who read the team without a roster row.
    let guardianParents: string[] = []
    if (channel.teamId) {
      const childIds = Array.from(new Set(teamMembers.map((m) => m.userId)))
      const links = await this.prisma.guardianRelationship.findMany({
        where: {
          clubId: channel.clubId,
          OR: [
            { teamId: channel.teamId, playerUserId: null },
            ...(childIds.length ? [{ playerUserId: { in: childIds } }] : []),
          ],
        },
        select: { parentUserId: true },
      })
      guardianParents = Array.from(new Set((links ?? []).map((row) => row.parentUserId)))
      // Stand-in coaches covering the team read it like its coaches.
      const standIns = await this.prisma.actingSession.findMany({
        where: { teamId: channel.teamId, clubId: channel.clubId, endedAt: null, expiresAt: { gt: new Date() }, role: 'COACH' },
        select: { actorUserId: true },
      })
      guardianParents = Array.from(new Set([...guardianParents, ...(standIns ?? []).map((row) => row.actorUserId)]))
    }
    const clubMemberships = channel.teamId
      ? await this.prisma.membership.findMany({
          where: {
            userId: { in: Array.from(new Set([...teamMembers.map((m) => m.userId), ...guardianParents])) },
            clubId: channel.clubId,
          },
          select: { userId: true, role: true },
        })
      : await this.prisma.membership.findMany({
          where: { clubId: channel.clubId },
          select: { userId: true, role: true },
        })
    // Only people who can open the chat: for a team chat by the team-access
    // rule (a transfer-market trial does not open it), for a club chat club
    // members.
    let userIds: string[]
    if (channel.teamId) {
      const holders = Array.from(new Set([...teamMembers.map((m) => m.userId), ...guardianParents]))
      const readable = await this.teamReadableIds(channel.clubId, channel.teamId, holders)
      userIds = holders.filter((id) => readable.has(id))
    } else {
      userIds = Array.from(new Set(clubMemberships.map((m) => m.userId)))
    }
    if (userIds.length === 0) return []

    if (visibility === 'MEMBERS') {
      return userIds
    }

    const membershipByUser = new Map(clubMemberships.map((m) => [m.userId, m.role]))
    const accessByUser = new Map<string, Array<{ role: string }>>()
    for (const m of teamMembers) {
      const list = accessByUser.get(m.userId) ?? []
      list.push({ role: m.role })
      accessByUser.set(m.userId, list)
    }

    return userIds.filter((userId) => {
      const access = {
        membership: membershipByUser.has(userId) ? { role: membershipByUser.get(userId)! } : null,
        activeTeamAccess: accessByUser.get(userId) ?? [],
      }
      return this.userMayRead(visibility, access)
    })
  }

  /** Coach/admin of the team or a club manager — may announce. */
  isManagerAccess(access: AccessCtx): boolean {
    return this.isCoach(access) || this.isAdmin(access)
  }

  private userMayRead(visibility: ChannelVisibility, access: AccessCtx): boolean {
    if (visibility === 'MEMBERS') return true
    if (visibility === 'COACHES_ONLY') return this.isCoach(access)
    // Eltern channel: the parents plus the team's coaches/club managers, so
    // the Trainerteam can actually answer the parents.
    if (visibility === 'PARENTS_ONLY') return this.isParent(access) || this.isCoach(access)
    if (visibility === 'ADMINS_ONLY') return this.isAdmin(access)
    return false
  }

  /**
   * Write rule per channel. Visibility gates read first. Then:
   *  - CLUB_NEWS: club OWNER/ADMIN only (H1: it was writable by everyone).
   *  - club-level ANNOUNCEMENTS: club OWNER/ADMIN only (M4).
   *  - team ANNOUNCEMENTS: that team's head/assistant coaches or club admins
   *    (a club-level COACH role is not staff of every team).
   */
  private userMayWrite(
    channel: { kind: string; visibility: string; teamId: string | null },
    access: AccessCtx,
    granted = false,
  ): boolean {
    if (!granted && !this.userMayRead(channel.visibility as ChannelVisibility, access)) return false
    const kind = channel.kind as ChannelKind
    if (kind === 'CLUB_NEWS') return this.isAdmin(access)
    if (kind === 'ANNOUNCEMENTS') {
      return channel.teamId ? this.isTeamStaff(access) : this.isAdmin(access)
    }
    return true
  }

  /**
   * Staff of the team whose (team-scoped) access context this is: club
   * OWNER/ADMIN or an active head/assistant coach of that team. Unlike
   * isCoach, a club-level COACH role alone does not count.
   */
  private isTeamStaff(access: AccessCtx): boolean {
    if (this.isAdmin(access)) return true
    return access.activeTeamAccess.some(
      (entry) => entry.role === 'HEAD_COACH' || entry.role === 'ASSISTANT_COACH',
    )
  }

  private isCoach(access: {
    membership?: { role: string } | null
    activeTeamAccess: Array<{ role: string }>
  }): boolean {
    if (
      access.membership?.role === 'OWNER' ||
      access.membership?.role === 'ADMIN' ||
      access.membership?.role === 'COACH'
    ) {
      return true
    }
    return access.activeTeamAccess.some(
      (entry) => entry.role === 'HEAD_COACH' || entry.role === 'ASSISTANT_COACH',
    )
  }

  private isParent(access: {
    membership?: { role: string } | null
    activeTeamAccess: Array<{ role: string }>
  }): boolean {
    return (
      access.membership?.role === 'PARENT' ||
      access.activeTeamAccess.some((entry) => entry.role === 'PARENT')
    )
  }

  private isAdmin(access: { membership?: { role: string } | null }): boolean {
    return access.membership?.role === 'OWNER' || access.membership?.role === 'ADMIN'
  }
}

const EPOCH = new Date(0)

function previewFor(content: string, type: string): string {
  if (type === 'VOICE') return 'Voice note'
  if (type === 'IMAGE') return 'Photo'
  if (type === 'VIDEO') return 'Video'
  if (type === 'FILE') return 'File'
  if (type === 'POLL') return 'Poll'
  if (type === 'RSVP_POLL') return 'RSVP poll'
  if (type === 'LINEUP') return 'Lineup'
  return content.slice(0, 80)
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32) || 'group'
  )
}

const CHANNEL_ROW_INCLUDE = {
  messages: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
    include: { sender: { select: { name: true } } },
  },
  team: { select: { displayName: true, name: true, ageGroup: true } },
}

type ChannelRow = {
  id: string
  clubId: string
  teamId: string | null
  slug: string
  kind: string
  name: string
  description: string | null
  archivedAt?: Date | null
  visibility: string
  createdAt: Date
  updatedAt: Date
  messages?: Array<{
    id: string
    senderId: string | null
    content: string
    messageType: string
    createdAt: Date
    sender?: { name: string | null } | null
  }>
  team?: { displayName: string | null; name: string; ageGroup: string | null } | null
}

function stripDecoration(channel: DecoratedChannel): SharedChannel {
  const {
    teamName: _teamName,
    muted: _muted,
    mutedUntil: _mutedUntil,
    lastMessageRaw: _raw,
    ...rest
  } = channel
  void _teamName
  void _muted
  void _mutedUntil
  void _raw
  return rest
}
