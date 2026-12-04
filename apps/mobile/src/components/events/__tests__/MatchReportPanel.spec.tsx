import React from 'react'
import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import type { MatchReport } from '@anstoss/shared'

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && 'count' in opts ? `${key}:${opts.count}` : key,
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}))
jest.mock('../../../utils/haptics', () => ({
  Haptics: { select: jest.fn(), success: jest.fn(), tap: jest.fn(), tapMedium: jest.fn(), tapHeavy: jest.fn() },
}))
const mockApi = jest.fn()
jest.mock('../../../api/client', () => ({ api: (...args: unknown[]) => mockApi(...args) }))

import { MatchReportPanel } from '../MatchReportPanel'

function report(overrides: Partial<MatchReport> = {}): MatchReport {
  return {
    eventId: 'match-1',
    opensAt: '2020-01-01T15:30:00.000Z',
    closesAt: '2020-01-03T15:30:00.000Z',
    isOpen: true,
    canReportOwn: true,
    canEditAll: false,
    canVote: true,
    myUserId: 'mia',
    myVote: null,
    totalVotes: 0,
    players: [
      { userId: 'mia', name: 'Mia', jerseyNumber: 9, goals: 0, assists: 0, motmVotes: 0 },
      { userId: 'leo', name: 'Leo', jerseyNumber: 7, goals: 1, assists: 0, motmVotes: 0 },
    ],
    ...overrides,
  }
}

const BASE = '/clubs/club-1/events/match-1/match-report'

describe('MatchReportPanel', () => {
  beforeEach(() => mockApi.mockReset())

  it('lets a player count up their goals and save them', async () => {
    mockApi.mockResolvedValueOnce(report())
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByTestId('match-report')).toBeTruthy())

    fireEvent.press(screen.getByTestId('match-report-goals-plus'))
    fireEvent.press(screen.getByTestId('match-report-goals-plus'))
    fireEvent.press(screen.getByTestId('match-report-assists-plus'))

    mockApi.mockResolvedValueOnce(report({
      players: [
        { userId: 'mia', name: 'Mia', jerseyNumber: 9, goals: 2, assists: 1, motmVotes: 0 },
        { userId: 'leo', name: 'Leo', jerseyNumber: 7, goals: 1, assists: 0, motmVotes: 0 },
      ],
    }))
    await act(async () => fireEvent.press(screen.getByTestId('match-report-save')))

    expect(mockApi).toHaveBeenLastCalledWith(`${BASE}/me`, { method: 'PUT', body: { goals: 2, assists: 1 } })
    expect(screen.getByText('matchReport.saved')).toBeTruthy()
  })

  it('never counts below zero', async () => {
    mockApi.mockResolvedValueOnce(report())
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByTestId('match-report')).toBeTruthy())

    fireEvent.press(screen.getByTestId('match-report-goals-minus'))
    expect(screen.queryByTestId('match-report-save')).toBeNull()
  })

  it('votes for a teammate but never offers yourself', async () => {
    mockApi.mockResolvedValueOnce(report())
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByTestId('match-report')).toBeTruthy())

    expect(screen.queryByTestId('match-report-vote-mia')).toBeNull()
    mockApi.mockResolvedValueOnce(report({ myVote: 'leo', totalVotes: 1 }))
    await act(async () => fireEvent.press(screen.getByTestId('match-report-vote-leo')))

    expect(mockApi).toHaveBeenLastCalledWith(`${BASE}/motm`, { method: 'POST', body: { playerUserId: 'leo' } })
  })

  it('tells a player the window has closed and offers a coach the edit list', async () => {
    mockApi.mockResolvedValueOnce(report({ isOpen: false, canReportOwn: false, canVote: false }))
    const player = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(player.getByText('matchReport.closedForYou')).toBeTruthy())
    expect(player.queryByTestId('match-report-edit-all')).toBeNull()

    mockApi.mockResolvedValueOnce(
      report({ isOpen: false, canReportOwn: false, canVote: false, canEditAll: true, myUserId: null }),
    )
    const coach = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(coach.getByTestId('match-report-edit-all')).toBeTruthy())
  })

  it('lists who scored and assisted', async () => {
    mockApi.mockResolvedValueOnce(report())
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByText('matchReport.scorersTitle')).toBeTruthy())
    expect(screen.getByText('matchReport.goalsCount:1')).toBeTruthy()
  })

  it('never loses a coach tap, even when taps come faster than the saves', async () => {
    mockApi.mockResolvedValueOnce(report({ canEditAll: true, canReportOwn: false, myUserId: null }))
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByTestId('match-report-edit-all')).toBeTruthy())
    fireEvent.press(screen.getByTestId('match-report-edit-all'))

    let release: (value: MatchReport) => void = () => undefined
    mockApi.mockImplementationOnce(() => new Promise<MatchReport>((resolve) => (release = resolve)))
    mockApi.mockImplementation(async (_path: string, init: { body: { goals: number; assists: number } }) =>
      report({
        canEditAll: true,
        canReportOwn: false,
        myUserId: null,
        players: [
          { userId: 'mia', name: 'Mia', jerseyNumber: 9, goals: 0, assists: 0, motmVotes: 0 },
          { userId: 'leo', name: 'Leo', jerseyNumber: 7, ...init.body, motmVotes: 0 },
        ],
      }),
    )

    const goalsPlus = screen.getAllByLabelText('matchReport.more')[2]
    const assistsPlus = screen.getAllByLabelText('matchReport.more')[3]
    fireEvent.press(goalsPlus)
    fireEvent.press(goalsPlus)
    fireEvent.press(assistsPlus)
    await act(async () => release(report({ canEditAll: true, canReportOwn: false, myUserId: null })))

    const leoSaves = mockApi.mock.calls.filter(([path]) => path === `${BASE}/players/leo`)
    expect(leoSaves[leoSaves.length - 1][1].body).toEqual({ goals: 3, assists: 1 })
  })

  it('offers a retry when the report cannot load', async () => {
    mockApi.mockRejectedValueOnce(new Error('offline'))
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByText('matchReport.loadFailed')).toBeTruthy())
    mockApi.mockResolvedValueOnce(report())
    await act(async () => fireEvent.press(screen.getByText('onboardingFlow.common.retry')))
    await waitFor(() => expect(screen.getByTestId('match-report')).toBeTruthy())
  })

  it('says so when a vote does not go through', async () => {
    mockApi.mockResolvedValueOnce(report())
    const screen = render(<MatchReportPanel clubId="club-1" eventId="match-1" locale="en" />)
    await waitFor(() => expect(screen.getByTestId('match-report')).toBeTruthy())
    mockApi.mockRejectedValueOnce(new Error('offline'))
    await act(async () => fireEvent.press(screen.getByTestId('match-report-vote-leo')))
    expect(screen.getByText('matchReport.voteFailed')).toBeTruthy()
  })
})
