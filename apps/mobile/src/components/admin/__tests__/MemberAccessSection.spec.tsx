import React from 'react'
import { fireEvent, render, waitFor } from '@testing-library/react-native'
import type { AdminMemberSummary } from '@anstoss/shared'

const mockApi = jest.fn()
let mockViewer = { id: 'owner', role: 'OWNER' }

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.defaultValue as string) ?? k }),
}))
jest.mock('../../../api/client', () => ({
  api: (...args: unknown[]) => mockApi(...args),
  ApiError: class ApiError extends Error {},
}))
jest.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: mockViewer.id }, activeClub: { role: mockViewer.role } }),
}))
// Sheets render their options as plain buttons so the flow can be driven.
// Like the real ones they call onClose right after onSelect / onSave.
jest.mock('../../SelectionSheet', () => {
  const { Pressable, Text, View } = require('react-native')
  return {
    SelectionSheet: ({ visible, title, options, onSelect, onClose }: any) =>
      visible ? (
        <View testID={`sheet:${title}`}>
          {options.map((o: any) => (
            <Pressable key={o.value} testID={`opt:${title}:${o.value}`} onPress={() => { onSelect(o.value); onClose() }}>
              <Text>{o.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null,
  }
})
jest.mock('../../MultiSelectSheet', () => {
  const { Pressable, Text, View } = require('react-native')
  return {
    MultiSelectSheet: ({ visible, options, selectedValues, onSave, onClose }: any) =>
      visible ? (
        <View testID="offices-sheet">
          {options.map((o: any) => (
            <Text key={o.value}>{`${o.value}:${o.disabled ? 'locked' : 'open'}`}</Text>
          ))}
          <Pressable testID="offices-save-add-captain" onPress={() => { onSave([...selectedValues, 'CAPTAIN']); onClose() }}>
            <Text>save</Text>
          </Pressable>
          <Pressable testID="offices-save-none" onPress={() => { onSave([]); onClose() }}>
            <Text>clear</Text>
          </Pressable>
        </View>
      ) : null,
  }
})

import { MemberAccessSection } from '../MemberAccessSection'

const summary = (over: Partial<AdminMemberSummary> = {}): AdminMemberSummary =>
  ({
    userId: 'p1',
    name: 'Pia',
    email: 'pia@example.com',
    avatarUrl: null,
    role: 'PLAYER',
    operationalRoles: [],
    isYouth: false,
    teams: [],
    contribution: null,
    sepaMandate: null,
    dataConsent: null,
    safeguarding: null,
    ...over,
  }) as AdminMemberSummary

const groups = [
  {
    teams: [
      {
        id: 't1',
        displayName: 'Erste Herren',
        coachAssignments: { headCoach: { userId: 'oldHead', name: 'Hanno' }, assistants: [{ userId: 'a1' }] },
      },
    ],
  },
]

beforeEach(() => {
  mockApi.mockReset()
  mockViewer = { id: 'owner', role: 'OWNER' }
})

describe('MemberAccessSection', () => {
  it('stays hidden on your own sheet and for non-admins', () => {
    const own = render(<MemberAccessSection clubId="c1" summary={summary({ userId: 'owner' })} onChanged={jest.fn()} />)
    expect(own.toJSON()).toBeNull()
    mockViewer = { id: 'coach', role: 'COACH' }
    const coach = render(<MemberAccessSection clubId="c1" summary={summary()} onChanged={jest.fn()} />)
    expect(coach.toJSON()).toBeNull()
  })

  it('makes a player a coach of a team in one flow and keeps the existing coaches', async () => {
    mockApi.mockResolvedValue(undefined)
    mockApi.mockResolvedValueOnce(groups) // open picker
    const onChanged = jest.fn()
    const screen = render(<MemberAccessSection clubId="c1" summary={summary()} onChanged={onChanged} />)

    fireEvent.press(screen.getByTestId('member-access-assign-team'))
    fireEvent.press(await screen.findByTestId('opt:memberAccess.pickTeamTitle:t1'))
    // choosing a team must lead to the next question, not close everything
    expect(await screen.findByTestId('sheet:memberAccess.pickSlotTitle')).toBeTruthy()
    mockApi.mockReset()
    mockApi.mockResolvedValueOnce(undefined) // role PATCH
    mockApi.mockResolvedValueOnce(groups) // fresh team read
    mockApi.mockResolvedValueOnce(undefined) // coaches POST
    fireEvent.press(await screen.findByTestId('opt:memberAccess.pickSlotTitle:ASSISTANT_COACH'))

    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(mockApi).toHaveBeenNthCalledWith(1, '/clubs/c1/members/p1/role', { method: 'PATCH', body: { role: 'COACH' } })
    expect(mockApi).toHaveBeenNthCalledWith(2, '/clubs/c1/team-groups')
    expect(mockApi).toHaveBeenNthCalledWith(3, '/clubs/c1/teams/t1/coaches', {
      method: 'POST',
      body: { headCoachUserId: 'oldHead', assistantCoachUserIds: ['a1', 'p1'] },
    })
  })

  it('never writes a coach list when the team cannot be re-read', async () => {
    const { Alert } = require('react-native')
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    mockApi.mockResolvedValueOnce(groups)
    const screen = render(
      <MemberAccessSection
        clubId="c1"
        summary={summary({ role: 'COACH', teams: [{ teamId: 't1', teamName: 'Erste Herren', role: 'ASSISTANT_COACH' }] })}
        onChanged={jest.fn()}
      />,
    )
    fireEvent.press(screen.getByTestId('member-access-team-t1'))
    mockApi.mockReset()
    mockApi.mockRejectedValueOnce(new Error('offline')) // the fresh read fails
    fireEvent.press(await screen.findByTestId('opt:memberAccess.manageTitle:REMOVE'))
    await waitFor(() => expect(mockApi).toHaveBeenCalledTimes(1))
    expect(mockApi).not.toHaveBeenCalledWith(expect.stringContaining('/coaches'), expect.anything())
  })

  it('removes a coach from a team and keeps the others', async () => {
    mockApi.mockResolvedValueOnce(undefined)
    const onChanged = jest.fn()
    const screen = render(
      <MemberAccessSection
        clubId="c1"
        summary={summary({ userId: 'a1', role: 'COACH', teams: [{ teamId: 't1', teamName: 'Erste Herren', role: 'ASSISTANT_COACH' }] })}
        onChanged={onChanged}
      />,
    )
    fireEvent.press(screen.getByTestId('member-access-team-t1'))
    mockApi.mockReset()
    mockApi.mockResolvedValueOnce(groups).mockResolvedValueOnce(undefined)
    fireEvent.press(await screen.findByTestId('opt:memberAccess.manageTitle:REMOVE'))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(mockApi).toHaveBeenLastCalledWith('/clubs/c1/teams/t1/coaches', {
      method: 'POST',
      body: { headCoachUserId: 'oldHead', assistantCoachUserIds: [] },
    })
  })

  it('changes the club role and offers a team to a new coach', async () => {
    mockApi.mockResolvedValueOnce(undefined).mockResolvedValueOnce(groups)
    const onChanged = jest.fn()
    const screen = render(<MemberAccessSection clubId="c1" summary={summary()} onChanged={onChanged} />)
    fireEvent.press(screen.getByTestId('member-access-role'))
    fireEvent.press(await screen.findByTestId('opt:clubStaff.roleChoiceTitle:COACH'))
    await waitFor(() => expect(screen.queryByTestId('sheet:memberAccess.pickTeamTitle')).toBeTruthy())
    expect(mockApi).toHaveBeenNthCalledWith(1, '/clubs/c1/members/p1/role', { method: 'PATCH', body: { role: 'COACH' } })
  })

  it('assigns and clears offices, with treasurer and secretary locked for admins', async () => {
    mockViewer = { id: 'admin', role: 'ADMIN' }
    mockApi.mockResolvedValue(undefined)
    const screen = render(<MemberAccessSection clubId="c1" summary={summary()} onChanged={jest.fn()} />)
    fireEvent.press(screen.getByTestId('member-access-offices'))
    expect(await screen.findByText('TREASURER:locked')).toBeTruthy()
    expect(screen.getByText('CAPTAIN:open')).toBeTruthy()
    fireEvent.press(screen.getByTestId('offices-save-add-captain'))
    await waitFor(() =>
      expect(mockApi).toHaveBeenCalledWith('/clubs/c1/members/p1/operational-roles', {
        method: 'PATCH',
        body: { operationalRoles: ['CAPTAIN'] },
      }),
    )
  })

  it('tells the admin when the role changed but the team step failed', async () => {
    const { Alert } = require('react-native')
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    mockApi.mockResolvedValueOnce(groups)
    const screen = render(<MemberAccessSection clubId="c1" summary={summary()} onChanged={jest.fn()} />)
    fireEvent.press(screen.getByTestId('member-access-assign-team'))
    fireEvent.press(await screen.findByTestId('opt:memberAccess.pickTeamTitle:t1'))
    mockApi.mockReset()
    mockApi.mockResolvedValueOnce(undefined).mockResolvedValueOnce(groups).mockRejectedValueOnce(new Error('boom'))
    fireEvent.press(await screen.findByTestId('opt:memberAccess.pickSlotTitle:HEAD_COACH'))
    await waitFor(() => expect(alert).toHaveBeenCalledWith('common.error', 'memberAccess.errorPartial'))
  })

  it('does not offer offices to an admin for someone who holds treasurer or secretary', () => {
    mockViewer = { id: 'admin', role: 'ADMIN' }
    const held = render(
      <MemberAccessSection clubId="c1" summary={summary({ operationalRoles: ['TREASURER'] })} onChanged={jest.fn()} />,
    )
    expect(held.queryByTestId('member-access-offices')).toBeNull()
    mockViewer = { id: 'owner', role: 'OWNER' }
    const owner = render(
      <MemberAccessSection clubId="c1" summary={summary({ operationalRoles: ['TREASURER'] })} onChanged={jest.fn()} />,
    )
    expect(owner.getByTestId('member-access-offices')).toBeTruthy()
  })

  it('says the role already changed when the team cannot be re-read after promoting', async () => {
    const { Alert } = require('react-native')
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    mockApi.mockResolvedValueOnce(groups)
    const onChanged = jest.fn()
    const screen = render(<MemberAccessSection clubId="c1" summary={summary()} onChanged={onChanged} />)
    fireEvent.press(screen.getByTestId('member-access-assign-team'))
    fireEvent.press(await screen.findByTestId('opt:memberAccess.pickTeamTitle:t1'))
    mockApi.mockReset()
    mockApi.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'))
    fireEvent.press(await screen.findByTestId('opt:memberAccess.pickSlotTitle:ASSISTANT_COACH'))
    await waitFor(() => expect(alert).toHaveBeenCalledWith('common.error', 'memberAccess.errorPartial'))
    expect(onChanged).toHaveBeenCalled()
    expect(mockApi).not.toHaveBeenCalledWith(expect.stringContaining('/coaches'), expect.anything())
  })

  it('refuses more than four offices instead of sending a request the API rejects', async () => {
    const { Alert } = require('react-native')
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined)
    const screen = render(
      <MemberAccessSection
        clubId="c1"
        summary={summary({ operationalRoles: ['SECRETARY', 'TREASURER', 'CAPTAIN', 'BOARD_MEMBER'] })}
        onChanged={jest.fn()}
      />,
    )
    fireEvent.press(screen.getByTestId('member-access-offices'))
    fireEvent.press(await screen.findByTestId('offices-save-add-captain')) // adds a fifth
    expect(alert).toHaveBeenCalledWith('common.error', 'aufgaben.errorInvalid')
    expect(mockApi).not.toHaveBeenCalled()
  })

  it('ignores a second tap while a change is running', async () => {
    let release: () => void = () => undefined
    mockApi.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    const screen = render(<MemberAccessSection clubId="c1" summary={summary({ role: 'COACH' })} onChanged={jest.fn()} />)
    fireEvent.press(screen.getByTestId('member-access-role'))
    const option = await screen.findByTestId('opt:clubStaff.roleChoiceTitle:PLAYER')
    fireEvent.press(option)
    fireEvent.press(option)
    expect(mockApi).toHaveBeenCalledTimes(1)
    release()
  })
})
