import { useCallback, useMemo, useRef, useState } from 'react'
import { Alert } from 'react-native'
import { useTranslation } from 'react-i18next'
import { ClubOperationalRole, MembershipRole } from '@anstoss/shared'
import type { AdminMemberSummary } from '@anstoss/shared'
import { api } from '../../api/client'
import { useAuth } from '../../context/AuthContext'
import { ListRow, SectionGroup, Text } from '../ui'
import { SelectionSheet } from '../SelectionSheet'
import { MultiSelectSheet } from '../MultiSelectSheet'
import { adminActionErrorKey } from './adminActions'
import {
  availableRoleChanges,
  CRITICAL_OFFICES,
  canChangeOffices,
  coachTeamsOf,
  nextCoachAssignments,
  OFFICE_ORDER,
  officeIsLocked,
  STAFF_MEMBERSHIP_ROLES,
  type CoachSlot,
} from './memberRoles'

type TeamOption = {
  id: string
  name: string
  headUserId: string | null
  headName: string | null
  assistantUserIds: string[]
}

type TeamGroupResponse = {
  teams?: Array<{
    id: string
    displayName: string
    coachAssignments?: {
      headCoach: { userId: string; name: string } | null
      assistants: Array<{ userId: string }>
    }
  }>
}

type Sheet =
  | { kind: 'role' }
  | { kind: 'offices' }
  | { kind: 'team'; promote: boolean }
  | { kind: 'slot'; team: TeamOption; promote: boolean }
  | { kind: 'manage'; teamId: string; teamName: string }
  | null

type Props = {
  clubId: string
  summary: AdminMemberSummary
  /** Reload the member and the list behind the sheet. */
  onChanged: () => void
}

/**
 * Everything an admin can give or take away for one person, in one place:
 * the club role, offices (Zuständigkeiten) and which teams they coach. Each
 * is a tap on the person's row; nothing needs an email invite.
 */
export function MemberAccessSection({ clubId, summary, onChanged }: Props) {
  const { t } = useTranslation()
  const { user, activeClub } = useAuth()
  const viewerRole = activeClub?.role ?? null
  const [sheet, setSheet] = useState<Sheet>(null)
  const [teams, setTeams] = useState<TeamOption[] | null>(null)
  const [busy, setBusy] = useState(false)
  // A ref, not state: two taps in the same frame must not both start a change.
  const inFlight = useRef(false)

  const coachTeams = useMemo(() => coachTeamsOf(summary.teams), [summary.teams])
  const isStaff = STAFF_MEMBERSHIP_ROLES.has(summary.role)
  const roleOptions = availableRoleChanges({
    viewerRole,
    viewerUserId: user?.id,
    memberUserId: summary.userId,
    memberRole: summary.role,
    coachesATeam: coachTeams.length > 0,
  })
  // The API refuses an admin's change for anyone who holds treasurer or
  // secretary (it must be sent and may not be), so only the owner can edit them.
  const holdsCriticalOffice = summary.operationalRoles.some((office) => CRITICAL_OFFICES.has(office))
  const officesAllowed =
    canChangeOffices(viewerRole, summary.role) &&
    !(viewerRole !== MembershipRole.OWNER && holdsCriticalOffice)
  const isAdminViewer = viewerRole === MembershipRole.OWNER || viewerRole === MembershipRole.ADMIN
  const isSelf = user?.id === summary.userId
  // Coaching and club roles are changed on the person, never on yourself or
  // on the owner (the server refuses both).
  const canCoach = isAdminViewer && !isSelf && summary.role !== MembershipRole.OWNER

  // The sheets call onSelect and then onClose. A sheet may only close itself:
  // clearing whatever is open would also close the next step that onSelect
  // just opened (team -> role in team).
  const closeIf = (kind: NonNullable<Sheet>['kind']) => () =>
    setSheet((current) => (current?.kind === kind ? null : current))

  const fail = useCallback(
    (error: unknown) => {
      Alert.alert(t('common.error'), t(adminActionErrorKey(error)))
    },
    [t],
  )

  const loadTeams = useCallback(async (silent = false): Promise<TeamOption[] | null> => {
    try {
      const groups = await api<TeamGroupResponse[]>(`/clubs/${clubId}/team-groups`)
      const flat = (Array.isArray(groups) ? groups : []).flatMap((group) =>
        (group.teams ?? []).map((team) => ({
          id: team.id,
          name: team.displayName,
          headUserId: team.coachAssignments?.headCoach?.userId ?? null,
          headName: team.coachAssignments?.headCoach?.name ?? null,
          assistantUserIds: (team.coachAssignments?.assistants ?? []).map((a) => a.userId),
        })),
      )
      setTeams(flat)
      return flat
    } catch {
      if (!silent) Alert.alert(t('common.error'), t('memberAccess.loadTeamsError'))
      return null
    }
  }, [clubId, t])

  const openTeamPicker = async (promote: boolean) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    const loaded = await loadTeams()
    inFlight.current = false
    setBusy(false)
    if (!loaded) return
    if (loaded.length === 0) {
      Alert.alert(t('memberAccess.noTeamsTitle'), t('memberAccess.noTeams'))
      return
    }
    setSheet({ kind: 'team', promote })
  }

  const patchRole = (role: MembershipRole) =>
    api(`/clubs/${clubId}/members/${summary.userId}/role`, { method: 'PATCH', body: { role } })

  const saveCoaches = (teamId: string, body: ReturnType<typeof nextCoachAssignments>) =>
    api(`/clubs/${clubId}/teams/${teamId}/coaches`, { method: 'POST', body })

  const changeRole = async (role: MembershipRole) => {
    setSheet(null)
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      await patchRole(role)
      onChanged()
      // A new coach has no team yet; ask for one straight away.
      if (role === MembershipRole.COACH && !isStaff) {
        const loaded = await loadTeams()
        if (loaded && loaded.length > 0) setSheet({ kind: 'team', promote: false })
      }
    } catch (error) {
      fail(error)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const assign = async (team: TeamOption, slot: CoachSlot | null, promote: boolean) => {
    setSheet(null)
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    let roleChanged = false
    try {
      if (promote) {
        await patchRole(MembershipRole.COACH)
        roleChanged = true
      }
      // Read the team again so a change made meanwhile is not overwritten:
      // the API replaces the whole coach list, so a stale or missing list
      // would remove the team's other coaches. Never guess: stop instead.
      const fresh = (await loadTeams(roleChanged))?.find((candidate) => candidate.id === team.id)
      if (!fresh) {
        if (roleChanged) {
          // The role is already changed; say so, so the admin can finish the team step.
          onChanged()
          Alert.alert(t('common.error'), t('memberAccess.errorPartial'))
        } else {
          Alert.alert(t('common.error'), t('memberAccess.loadTeamsError'))
        }
        return
      }
      await saveCoaches(
        team.id,
        nextCoachAssignments(
          { headUserId: fresh.headUserId, assistantUserIds: fresh.assistantUserIds },
          summary.userId,
          slot,
        ),
      )
      onChanged()
    } catch (error) {
      if (roleChanged) {
        onChanged()
        Alert.alert(t('common.error'), t('memberAccess.errorPartial'))
      } else {
        fail(error)
      }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const saveOffices = async (offices: ClubOperationalRole[]) => {
    setSheet(null)
    // The API accepts at most four offices per person.
    if (offices.length > 4) {
      Alert.alert(t('common.error'), t('aufgaben.errorInvalid'))
      return
    }
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      await api(`/clubs/${clubId}/members/${summary.userId}/operational-roles`, {
        method: 'PATCH',
        body: { operationalRoles: offices },
      })
      onChanged()
    } catch (error) {
      fail(error)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  if (!isAdminViewer || isSelf) return null
  const roleLabel = (role: string) => t(`roles.${role}`, { defaultValue: role })
  const officeLabels = summary.operationalRoles.map((office) =>
    t(`clubStaff.operationalRole.${office}`, { defaultValue: office }),
  )
  const slotLabel = (slot: string) => t(`teamRoles.${slot}`, { defaultValue: slot })

  return (
    <>
      <SectionGroup header={t('memberAccess.header')}>
        <ListRow
          testID="member-access-role"
          title={t('memberAccess.clubRole')}
          right={
            <Text variant="body" color="secondary" numberOfLines={1}>
              {roleLabel(summary.role)}
            </Text>
          }
          showChevron={roleOptions.length > 0}
          disabled={busy || roleOptions.length === 0}
          onPress={roleOptions.length > 0 ? () => setSheet({ kind: 'role' }) : undefined}
        />
        {officesAllowed ? (
          <ListRow
            testID="member-access-offices"
            title={t('clubStaff.operationalRolesCta')}
            right={
              <Text variant="body" color="secondary" numberOfLines={1}>
                {officeLabels.length > 0 ? officeLabels.join(' · ') : t('memberAccess.none')}
              </Text>
            }
            showChevron
            disabled={busy}
            onPress={() => setSheet({ kind: 'offices' })}
          />
        ) : null}
        {coachTeams.map((team) => (
          <ListRow
            key={`${team.teamId}-${team.role}`}
            testID={`member-access-team-${team.teamId}`}
            title={team.teamName}
            subtitle={slotLabel(team.role)}
            showChevron
            disabled={busy}
            onPress={() => setSheet({ kind: 'manage', teamId: team.teamId, teamName: team.teamName })}
          />
        ))}
        {canCoach ? (
          <ListRow
            testID="member-access-assign-team"
            title={isStaff ? t('memberAccess.assignTeam') : t('memberAccess.makeCoach')}
            subtitle={isStaff ? t('memberAccess.assignTeamHint') : t('memberAccess.makeCoachHint')}
            subtitleNumberOfLines={3}
            showChevron
            disabled={busy}
            onPress={() => void openTeamPicker(!isStaff)}
          />
        ) : null}
      </SectionGroup>

      <SelectionSheet
        visible={sheet?.kind === 'role'}
        title={t('clubStaff.roleChoiceTitle', { name: summary.name })}
        description={
          coachTeams.length > 0
            ? t('memberAccess.demoteBlocked')
            : viewerRole === MembershipRole.ADMIN
              ? t('clubStaff.roleChoiceBody')
              : `${t('clubStaff.roleChoiceBody')} ${t('clubStaff.adminLimitHint')}`
        }
        options={roleOptions.map((role) => ({ label: roleLabel(role), value: role }))}
        selectedValue={summary.role as MembershipRole}
        onSelect={(role) => void changeRole(role)}
        onClose={closeIf('role')}
      />

      <MultiSelectSheet
        visible={sheet?.kind === 'offices'}
        title={t('clubStaff.operationalRolesSheetTitle', { name: summary.name })}
        description={
          viewerRole === MembershipRole.ADMIN
            ? t('clubStaff.operationalRolesSheetBodyAdmin')
            : t('clubStaff.operationalRolesSheetBodyOwner')
        }
        options={OFFICE_ORDER.map((office) => ({
          label: t(`clubStaff.operationalRole.${office}`),
          value: office,
          disabled: officeIsLocked(viewerRole, office),
        }))}
        selectedValues={summary.operationalRoles as ClubOperationalRole[]}
        saveLabel={t('common.save')}
        onSave={(offices) => void saveOffices(offices)}
        onClose={closeIf('offices')}
      />

      <SelectionSheet
        visible={sheet?.kind === 'team'}
        title={t('memberAccess.pickTeamTitle', { name: summary.name })}
        description={t('memberAccess.pickTeamBody', { name: summary.name })}
        options={(teams ?? []).map((team) => ({
          label: team.name,
          value: team.id,
          description: currentSlot(team, summary.userId, slotLabel),
        }))}
        selectedValue=""
        onSelect={(teamId) => {
          const team = teams?.find((candidate) => candidate.id === teamId)
          if (team && sheet?.kind === 'team') setSheet({ kind: 'slot', team, promote: sheet.promote })
        }}
        onClose={closeIf('team')}
      />

      <SelectionSheet<CoachSlot>
        visible={sheet?.kind === 'slot'}
        title={t('memberAccess.pickSlotTitle', {
          team: sheet?.kind === 'slot' ? sheet.team.name : '',
        })}
        options={[
          {
            label: slotLabel('HEAD_COACH'),
            value: 'HEAD_COACH',
            description:
              sheet?.kind !== 'slot' || sheet.team.headUserId === summary.userId
                ? undefined
                : sheet.team.headName
                  ? t('memberAccess.replaces', { name: sheet.team.headName })
                  : t('memberAccess.noHeadYet'),
          },
          { label: slotLabel('ASSISTANT_COACH'), value: 'ASSISTANT_COACH' },
        ]}
        selectedValue={'' as CoachSlot}
        onSelect={(slot) => {
          if (sheet?.kind === 'slot') void assign(sheet.team, slot, sheet.promote)
        }}
        onClose={closeIf('slot')}
      />

      <SelectionSheet<CoachSlot | 'REMOVE'>
        visible={sheet?.kind === 'manage'}
        title={t('memberAccess.manageTitle', {
          name: summary.name,
          team: sheet?.kind === 'manage' ? sheet.teamName : '',
        })}
        options={[
          ...(['HEAD_COACH', 'ASSISTANT_COACH'] as CoachSlot[])
            .filter((slot) => !coachTeams.some((c) => sheet?.kind === 'manage' && c.teamId === sheet.teamId && c.role === slot))
            .map((slot) => ({ label: t('memberAccess.switchTo', { role: slotLabel(slot) }), value: slot })),
          { label: t('memberAccess.removeFromTeam'), value: 'REMOVE' as const },
        ]}
        selectedValue={'' as CoachSlot | 'REMOVE'}
        onSelect={(choice) => {
          if (sheet?.kind !== 'manage') return
          // `assign` reloads the team itself; this only names it.
          const team = teams?.find((candidate) => candidate.id === sheet.teamId) ?? {
            id: sheet.teamId,
            name: sheet.teamName,
            headUserId: null,
            headName: null,
            assistantUserIds: [],
          }
          void assign(team, choice === 'REMOVE' ? null : choice, false)
        }}
        onClose={closeIf('manage')}
      />
    </>
  )
}

function currentSlot(
  team: TeamOption,
  userId: string,
  slotLabel: (slot: string) => string,
): string | undefined {
  if (team.headUserId === userId) return slotLabel('HEAD_COACH')
  if (team.assistantUserIds.includes(userId)) return slotLabel('ASSISTANT_COACH')
  return undefined
}
