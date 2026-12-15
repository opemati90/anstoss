import { ClubOperationalRole, MembershipRole } from '@anstoss/shared'

/**
 * Pure rules for the "Rollen & Zugriff" section of the member sheet. They
 * mirror what the API accepts (users.service updateClubMemberRole /
 * updateOperationalRoles, teams.service updateTeamCoachAssignments), so the
 * sheet only offers changes that will go through. The server stays the
 * authority; these keep the admin from tapping into an error.
 */

export const STAFF_MEMBERSHIP_ROLES = new Set<string>([
  MembershipRole.OWNER,
  MembershipRole.ADMIN,
  MembershipRole.COACH,
])

export const OFFICE_ORDER: ClubOperationalRole[] = [
  ClubOperationalRole.SECRETARY,
  ClubOperationalRole.TREASURER,
  ClubOperationalRole.TEAM_COORDINATOR,
  ClubOperationalRole.CAPTAIN,
  ClubOperationalRole.BOARD_MEMBER,
  ClubOperationalRole.SUPPORT_STAFF,
]

/** Only an owner may hand out or take back these. */
export const CRITICAL_OFFICES = new Set<string>([
  ClubOperationalRole.SECRETARY,
  ClubOperationalRole.TREASURER,
])

export type CoachSlot = 'HEAD_COACH' | 'ASSISTANT_COACH'

export function isCoachSlot(role: string): role is CoachSlot {
  return role === 'HEAD_COACH' || role === 'ASSISTANT_COACH'
}

/** The teams this person coaches (not the ones they play in). */
export function coachTeamsOf<T extends { role: string }>(teams: T[]): Array<T & { role: CoachSlot }> {
  return teams.filter((team): team is T & { role: CoachSlot } => isCoachSlot(team.role))
}

/**
 * Club roles this admin may give the member right now. A person who still
 * coaches a team cannot become a plain player or parent: the server asks for
 * the squad to be reassigned first.
 */
export function availableRoleChanges(input: {
  viewerRole: string | null | undefined
  viewerUserId: string | null | undefined
  memberUserId: string
  memberRole: string
  coachesATeam: boolean
}): MembershipRole[] {
  const { viewerRole, viewerUserId, memberUserId, memberRole, coachesATeam } = input
  if (!viewerUserId || viewerUserId === memberUserId) return []
  if (memberRole === MembershipRole.OWNER) return []
  const demotions = coachesATeam ? [] : [MembershipRole.PLAYER, MembershipRole.PARENT]
  let options: MembershipRole[] = []
  if (viewerRole === MembershipRole.OWNER) {
    options = [MembershipRole.ADMIN, MembershipRole.COACH, ...demotions]
  } else if (viewerRole === MembershipRole.ADMIN) {
    if (memberRole === MembershipRole.ADMIN) return []
    options = [MembershipRole.COACH, ...demotions]
  }
  return options.filter((role) => role !== memberRole)
}

/** Whether this admin may change the member's offices at all. */
export function canChangeOffices(
  viewerRole: string | null | undefined,
  memberRole: string,
): boolean {
  if (viewerRole === MembershipRole.OWNER) return true
  if (viewerRole !== MembershipRole.ADMIN) return false
  return memberRole !== MembershipRole.OWNER && memberRole !== MembershipRole.ADMIN
}

/** Admins may not touch the critical offices; owners may. */
export function officeIsLocked(viewerRole: string | null | undefined, office: string): boolean {
  return viewerRole !== MembershipRole.OWNER && CRITICAL_OFFICES.has(office)
}

export type TeamCoaches = { headUserId: string | null; assistantUserIds: string[] }

/**
 * The full coach list to send for a team after one person is given a slot or
 * removed. The API replaces the whole list, so everyone already there is kept.
 * `slot: null` removes the person from the team.
 */
export function nextCoachAssignments(
  current: TeamCoaches,
  userId: string,
  slot: CoachSlot | null,
): { headCoachUserId: string | null; assistantCoachUserIds: string[] } {
  let head = current.headUserId
  let assistants = current.assistantUserIds.filter((id) => id !== userId)
  if (head === userId) head = null
  if (slot === 'HEAD_COACH') head = userId
  if (slot === 'ASSISTANT_COACH') assistants = [...assistants, userId]
  return { headCoachUserId: head, assistantCoachUserIds: assistants }
}
