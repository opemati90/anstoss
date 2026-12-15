import { MembershipRole } from '@anstoss/shared'
import {
  availableRoleChanges,
  canChangeOffices,
  coachTeamsOf,
  nextCoachAssignments,
  officeIsLocked,
} from '../memberRoles'

const base = { viewerUserId: 'admin', memberUserId: 'm1', coachesATeam: false }

describe('availableRoleChanges', () => {
  it('lets an owner pick every other role for a player', () => {
    expect(
      availableRoleChanges({ ...base, viewerRole: 'OWNER', memberRole: 'PLAYER' }),
    ).toEqual([MembershipRole.ADMIN, MembershipRole.COACH, MembershipRole.PARENT])
  })
  it('lets an admin make a player a coach but not an admin', () => {
    const options = availableRoleChanges({ ...base, viewerRole: 'ADMIN', memberRole: 'PLAYER' })
    expect(options).toContain(MembershipRole.COACH)
    expect(options).not.toContain(MembershipRole.ADMIN)
  })
  it('does not let an admin change another admin or the owner', () => {
    expect(availableRoleChanges({ ...base, viewerRole: 'ADMIN', memberRole: 'ADMIN' })).toEqual([])
    expect(availableRoleChanges({ ...base, viewerRole: 'OWNER', memberRole: 'OWNER' })).toEqual([])
  })
  it('never offers changes on yourself', () => {
    expect(
      availableRoleChanges({ ...base, viewerRole: 'OWNER', memberRole: 'COACH', memberUserId: 'admin' }),
    ).toEqual([])
  })
  it('holds back player and parent while the person still coaches a team', () => {
    expect(
      availableRoleChanges({ ...base, viewerRole: 'OWNER', memberRole: 'COACH', coachesATeam: true }),
    ).toEqual([MembershipRole.ADMIN])
  })
  it('offers nothing to a coach or player viewer', () => {
    expect(availableRoleChanges({ ...base, viewerRole: 'COACH', memberRole: 'PLAYER' })).toEqual([])
  })
})

describe('offices', () => {
  it('locks treasurer and secretary for admins, not owners', () => {
    expect(officeIsLocked('ADMIN', 'TREASURER')).toBe(true)
    expect(officeIsLocked('ADMIN', 'CAPTAIN')).toBe(false)
    expect(officeIsLocked('OWNER', 'SECRETARY')).toBe(false)
  })
  it('keeps admins away from owners and other admins', () => {
    expect(canChangeOffices('ADMIN', 'PLAYER')).toBe(true)
    expect(canChangeOffices('ADMIN', 'ADMIN')).toBe(false)
    expect(canChangeOffices('ADMIN', 'OWNER')).toBe(false)
    expect(canChangeOffices('OWNER', 'ADMIN')).toBe(true)
    expect(canChangeOffices('COACH', 'PLAYER')).toBe(false)
  })
})

describe('nextCoachAssignments (the API replaces the whole list)', () => {
  const team = { headUserId: 'head', assistantUserIds: ['a1', 'a2'] }
  it('adds an assistant and keeps everyone else', () => {
    expect(nextCoachAssignments(team, 'new', 'ASSISTANT_COACH')).toEqual({
      headCoachUserId: 'head',
      assistantCoachUserIds: ['a1', 'a2', 'new'],
    })
  })
  it('a new head replaces the old head and keeps the assistants', () => {
    expect(nextCoachAssignments(team, 'new', 'HEAD_COACH')).toEqual({
      headCoachUserId: 'new',
      assistantCoachUserIds: ['a1', 'a2'],
    })
  })
  it('removing an assistant keeps the head and the other assistant', () => {
    expect(nextCoachAssignments(team, 'a1', null)).toEqual({
      headCoachUserId: 'head',
      assistantCoachUserIds: ['a2'],
    })
  })
  it('removing the head leaves the assistants', () => {
    expect(nextCoachAssignments(team, 'head', null)).toEqual({
      headCoachUserId: null,
      assistantCoachUserIds: ['a1', 'a2'],
    })
  })
  it('moving the head to assistant does not leave them in both places', () => {
    expect(nextCoachAssignments(team, 'head', 'ASSISTANT_COACH')).toEqual({
      headCoachUserId: null,
      assistantCoachUserIds: ['a1', 'a2', 'head'],
    })
  })
  it('moving an assistant to head takes them out of the assistants', () => {
    expect(nextCoachAssignments(team, 'a1', 'HEAD_COACH')).toEqual({
      headCoachUserId: 'a1',
      assistantCoachUserIds: ['a2'],
    })
  })
})

describe('coachTeamsOf', () => {
  it('keeps only the teams the person coaches', () => {
    expect(
      coachTeamsOf([
        { teamId: '1', role: 'PLAYER' },
        { teamId: '2', role: 'HEAD_COACH' },
        { teamId: '3', role: 'ASSISTANT_COACH' },
        { teamId: '4', role: 'PARENT' },
      ]).map((t) => t.teamId),
    ).toEqual(['2', '3'])
  })
})
