import React from 'react'
import { render } from '@testing-library/react-native'

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn() }),
  router: { push: jest.fn() },
}))
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
jest.mock('../../context/ClubThemeContext', () => ({
  useClubColors: () => ({ primary: '#000', textInverse: '#fff', surfaceMuted: '#eee', textSecondary: '#666' }),
}))

import { paidPlansEnabled } from '../paidPlans'
import { PaywallSheet } from '../../components/billing/PaywallSheet'
import { UpgradePrompt } from '../../components/billing/UpgradePrompt'

/**
 * Anstoss launches free. With paid plans off the app must never show a plan,
 * a price or an upgrade prompt, because there is nothing to buy.
 */
describe('free launch (paid plans switched off)', () => {
  const saved = process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED

  beforeEach(() => {
    delete process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED
  })

  afterAll(() => {
    if (saved === undefined) delete process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED
    else process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED = saved
  })

  it('is off unless a build switches it on', () => {
    expect(paidPlansEnabled()).toBe(false)
    process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED = 'false'
    expect(paidPlansEnabled()).toBe(false)
    process.env.EXPO_PUBLIC_PAID_PLANS_ENABLED = 'true'
    expect(paidPlansEnabled()).toBe(true)
  })

  it('renders no paywall sheet even when a screen asks for one', () => {
    const { toJSON } = render(<PaywallSheet visible onClose={jest.fn()} />)
    expect(toJSON()).toBeNull()
  })

  it('renders no inline upgrade prompt', () => {
    const { toJSON, queryByTestId } = render(<UpgradePrompt feature="liveTicker" />)
    expect(queryByTestId('upgrade-prompt')).toBeNull()
    expect(toJSON()).toBeNull()
  })
})
