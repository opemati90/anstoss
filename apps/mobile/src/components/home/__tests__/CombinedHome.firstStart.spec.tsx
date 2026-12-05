import React from 'react'
import { render, waitFor } from '@testing-library/react-native'

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}))
const mockApi = jest.fn()
jest.mock('../../../api/client', () => ({
  api: (...args: unknown[]) => mockApi(...args),
  ApiError: class extends Error {},
}))
jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useFocusEffect: (cb: () => void) => {
    const { useEffect } = jest.requireActual('react')
    useEffect(cb, [cb])
  },
}))
let mockInbox = { joinRequests: { count: 0 }, overdueDues: { count: 0 } }
jest.mock('../../admin/useAdminInbox', () => ({
  useAdminInbox: () => ({ inbox: mockInbox, refresh: jest.fn() }),
}))
jest.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'me' }, activeClub: { club: { name: 'SV Test' } } }),
}))
jest.mock('../../../utils/featureFlags', () => ({ isFeatureEnabled: () => false }))
jest.mock('../useHomeLocale', () => ({ useHomeLocale: () => 'en' }))

import { CombinedHome } from '../CombinedHome'

/** The team's players: you (when you play) plus `others`. */
function respond(others: number, includeMe = true) {
  const squad = [
    ...(includeMe ? [{ userId: 'me', role: 'PLAYER' }] : []),
    ...Array.from({ length: others }, (_, i) => ({ userId: `p${i}`, role: 'PLAYER' })),
    { userId: 'coach-2', role: 'HEAD_COACH' },
  ]
  const players = squad.filter((m) => m.role === 'PLAYER').length
  mockApi.mockImplementation(async (path: string) =>
    path.includes('/roster-ops') ? { squadCount: players, squad } : [],
  )
}

describe('CombinedHome on a fresh team', () => {
  beforeEach(() => {
    mockApi.mockReset()
    mockInbox = { joinRequests: { count: 0 }, overdueDues: { count: 0 } }
  })

  it('shows the first steps, invite included, when no one else plays on the team', async () => {
    respond(0)
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['PLAYER', 'COACH', 'BOARD']} />)
    await waitFor(() => expect(screen.getByTestId('coach-first-start')).toBeTruthy())
    expect(screen.getByText('Invite your team')).toBeTruthy()
    expect(screen.queryByText('Nothing planned yet')).toBeNull()
  })

  it('offers to add a training or match once the team is in', async () => {
    respond(12)
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['COACH', 'BOARD']} />)
    await waitFor(() => expect(screen.getByText('Nothing planned yet')).toBeTruthy())
    expect(screen.queryByTestId('coach-first-start')).toBeNull()
    expect(screen.getByText('homeHub.coach.addTrainingOrMatch')).toBeTruthy()
  })

  it('never lists zero join requests or zero open fees', async () => {
    respond(12)
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['BOARD']} />)
    await waitFor(() => expect(mockApi).toHaveBeenCalled())
    expect(screen.queryByText('{{count}} join requests')).toBeNull()
    expect(screen.queryByText('As board member')).toBeNull()
  })

  it('does not treat a team with one other player as empty', async () => {
    respond(1, false)
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['PLAYER', 'COACH']} />)
    await waitFor(() => expect(screen.getByText('Nothing planned yet')).toBeTruthy())
    expect(screen.queryByTestId('coach-first-start')).toBeNull()
  })

  it('counts a new player who is not listed in the squad yet', async () => {
    mockApi.mockImplementation(async (path: string) =>
      path.includes('/roster-ops')
        ? { squadCount: 2, squad: [{ userId: 'me', role: 'PLAYER' }], operations: { newPlayers: [] } }
        : [],
    )
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['PLAYER', 'COACH']} />)
    await waitFor(() => expect(screen.getByText('Nothing planned yet')).toBeTruthy())
    expect(screen.queryByTestId('coach-first-start')).toBeNull()
  })

  it('does not subtract a coach who does not play', async () => {
    mockApi.mockImplementation(async (path: string) =>
      path.includes('/roster-ops')
        ? { squadCount: 1, squad: [{ userId: 'me', role: 'HEAD_COACH' }, { userId: 'p1', role: 'PLAYER' }] }
        : [],
    )
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['COACH']} />)
    await waitFor(() => expect(screen.getByText('Nothing planned yet')).toBeTruthy())
    expect(screen.queryByTestId('coach-first-start')).toBeNull()
  })

  it('lists join requests when there are some', async () => {
    respond(12)
    mockInbox = { joinRequests: { count: 2 }, overdueDues: { count: 0 } }
    const screen = render(<CombinedHome clubId="c" teamId="t" hats={['BOARD']} />)
    await waitFor(() => expect(screen.getByText('As board member')).toBeTruthy())
    expect(screen.queryByText('{{count}} fees open')).toBeNull()
  })
})
