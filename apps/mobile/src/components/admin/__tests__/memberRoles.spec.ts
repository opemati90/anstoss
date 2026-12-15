import { MembershipRole } from '@anstoss/shared'
import {
  availableRoleChanges,
  canChangeOffices,
  coachTeamsOf,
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
