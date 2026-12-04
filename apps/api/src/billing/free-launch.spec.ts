import { PLAN_FEATURES, UNLIMITED_PLAN_LIMIT } from '@anstoss/shared'
import { BadRequestException } from '@nestjs/common'
import { BillingService } from './billing.service'
import {
  ClubEntitlementsService,
  FREE_LAUNCH_FEATURES,
  paidPlansEnabled,
} from './club-entitlements.service'

/**
 * Anstoss launches free. With paid plans switched off no club may meet a cap
 * or a feature gate, because there is nothing it could buy to get past one.
 */
describe('free launch (paid plans switched off)', () => {
  const saved = process.env.ANSTOSS_PAID_PLANS_ENABLED

  beforeEach(() => {
    delete process.env.ANSTOSS_PAID_PLANS_ENABLED
  })

  afterAll(() => {
    if (saved === undefined) delete process.env.ANSTOSS_PAID_PLANS_ENABLED
    else process.env.ANSTOSS_PAID_PLANS_ENABLED = saved
  })

  function serviceWithNoGrants(usage = { teams: 0, players: 0 }) {
    const prisma = {
      entitlementGrant: { findMany: jest.fn().mockResolvedValue([]) },
      team: { count: jest.fn().mockResolvedValue(usage.teams) },
      teamMember: { count: jest.fn().mockResolvedValue(usage.players) },
      rosterSlot: { count: jest.fn().mockResolvedValue(0) },
    }
    return new ClubEntitlementsService(prisma as never, { log: jest.fn() } as never)
  }

  it('is off unless explicitly switched on', () => {
    expect(paidPlansEnabled({})).toBe(false)
    expect(paidPlansEnabled({ ANSTOSS_PAID_PLANS_ENABLED: 'false' })).toBe(false)
    expect(paidPlansEnabled({ ANSTOSS_PAID_PLANS_ENABLED: 'true' })).toBe(true)
  })

  it('gives a club with no grant every feature and no team or player cap', async () => {
    const resolved = await serviceWithNoGrants().resolve('club-1')

    expect(resolved.limits).toEqual({ teams: UNLIMITED_PLAN_LIMIT, players: UNLIMITED_PLAN_LIMIT })
    // Callers that check the tier directly (studio, fee reminders) must not
    // treat a free-launch club as the capped free tier.
    expect(resolved.tier).toBe('PRO')
    expect(resolved.features).toEqual(expect.arrayContaining([...FREE_LAUNCH_FEATURES]))
    // The slugs the app and API gate on must all be present.
    expect(resolved.features).toEqual(
      expect.arrayContaining(['bank_reconciliation', 'sponsor_logos', 'motm_archive']),
    )
  })

  it('unlocks the same plan features a paying club would have', async () => {
    const service = serviceWithNoGrants()
    const paidOnly = PLAN_FEATURES.filter((f) => f !== 'chatTranslation' && f !== 'actingSessions')

    for (const feature of paidOnly) {
      await expect(service.hasFeature('club-1', feature)).resolves.toBe(true)
    }
  })

  it('sends nothing to Stripe: checkout, subscription and account setup all refuse', async () => {
    const stripe = {
      checkout: { sessions: { create: jest.fn() } },
      subscriptions: { create: jest.fn() },
      accounts: { create: jest.fn() },
      accountLinks: { create: jest.fn() },
      customers: { create: jest.fn() },
      prices: { retrieve: jest.fn() },
    }
    const prisma = { club: { findUnique: jest.fn() }, planDefinition: { findFirst: jest.fn() } }
    const billing = new BillingService(prisma as never, {} as never, stripe as never, {} as never)

    await expect(billing.createCheckoutSession('club-1', 'price_1')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(billing.createSubscription('club-1', 'price_1')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(
      billing.createConnectAccount('club-1', 'https://a.test/return', 'https://a.test/refresh'),
    ).rejects.toBeInstanceOf(BadRequestException)

    for (const call of [
      stripe.checkout.sessions.create,
      stripe.subscriptions.create,
      stripe.accounts.create,
      stripe.accountLinks.create,
      stripe.customers.create,
      stripe.prices.retrieve,
    ]) {
      expect(call).not.toHaveBeenCalled()
    }
    // Refused before any club data is even read.
    expect(prisma.club.findUnique).not.toHaveBeenCalled()
  })

  it('starts no trial: the club already has everything', async () => {
    const prisma = {
      entitlementGrant: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      membership: { findUnique: jest.fn().mockResolvedValue({ role: 'OWNER', operationalRoles: [] }) },
      team: { count: jest.fn().mockResolvedValue(0) },
      teamMember: { count: jest.fn().mockResolvedValue(0) },
      rosterSlot: { count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn(),
    }
    const service = new ClubEntitlementsService(prisma as never, { log: jest.fn() } as never)
    jest.spyOn(service, 'usage').mockResolvedValue({ teams: 0, players: 0 } as never)

    const plan = await service.startTrial('club-1', 'user-1')

    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
    expect(plan.trialEndsAt).toBeNull()
  })

  it('still applies the free tier caps once paid plans are switched on', async () => {
    process.env.ANSTOSS_PAID_PLANS_ENABLED = 'true'

    const resolved = await serviceWithNoGrants().resolve('club-1')

    expect(resolved.limits).toEqual({ teams: 1, players: 30 })
    expect(resolved.features).not.toContain('bank_reconciliation')
    await expect(serviceWithNoGrants().hasFeature('club-1', 'liveTicker')).resolves.toBe(false)
  })
})
