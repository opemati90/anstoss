import { Reflector } from '@nestjs/core'
import { RateLimitExceededError } from '@anstoss/shared'

type LimitResult = { success: boolean; remaining: number; reset: number }

const NOW = 1_800_000_000_000
const WINDOW_MS: Record<string, number> = {
  '1 s': 1_000,
  '1 m': 60_000,
  '10 m': 600_000,
  '15 m': 900_000,
  '1 h': 3_600_000,
  '1 d': 86_400_000,
}

/** Every limiter the guard builds, by prefix, with the limit it was given. */
const configured = new Map<string, { tokens: number; window: string }>()
const limitCalls: Array<{ prefix: string; identifier: string }> = []
/** Prefixes that refuse, prefixes whose store call rejects, prefixes that hang. */
const blockedPrefixes = new Set<string>()
const failingPrefixes = new Set<string>()
const hangingPrefixes = new Set<string>()

jest.mock('@upstash/redis', () => ({ Redis: jest.fn() }))
jest.mock('@upstash/ratelimit', () => {
  class Ratelimit {
    static slidingWindow(tokens: number, window: string) {
      return { tokens, window }
    }
    private readonly prefix: string
    private readonly tokens: number
    private readonly window: string
    constructor(options: { prefix: string; limiter: { tokens: number; window: string } }) {
      this.prefix = options.prefix
      this.tokens = options.limiter.tokens
      this.window = options.limiter.window
      configured.set(this.prefix, options.limiter)
    }
    limit(identifier: string): Promise<LimitResult> {
      limitCalls.push({ prefix: this.prefix, identifier })
      if (failingPrefixes.has(this.prefix)) return Promise.reject(new Error('store down'))
      if (hangingPrefixes.has(this.prefix)) return new Promise(() => {})
      const blocked = blockedPrefixes.has(this.prefix)
      return Promise.resolve({
        success: !blocked,
        remaining: blocked ? 0 : this.tokens - 1,
        reset: NOW + WINDOW_MS[this.window],
      })
    }
  }
  return { Ratelimit }
})

import { RateLimitGuard, rateLimitAddressKey, type RateLimitType } from './rate-limit.guard'
import { signSessionToken } from '../auth/otp/jwt.util'

function buildContext(type: RateLimitType | undefined, request: Record<string, unknown>) {
  const response = { setHeader: jest.fn() }
  const reflector = { getAllAndOverride: jest.fn(() => type) } as unknown as Reflector
  const context = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
    getHandler: jest.fn(),
    getClass: jest.fn(),
  } as any
  const guard = new RateLimitGuard(reflector)
  jest.spyOn((guard as any).logger, 'error').mockImplementation(() => undefined)
  return { guard, context, response }
}

const prefixes = () => limitCalls.map((call) => call.prefix)
const anonymous = { method: 'POST', ip: '203.0.113.9' }

describe('RateLimitGuard per-address policies', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    limitCalls.length = 0
    configured.clear()
    blockedPrefixes.clear()
    failingPrefixes.clear()
    hangingPrefixes.clear()
    process.env.UPSTASH_REDIS_URL = 'https://example.upstash.io'
    process.env.UPSTASH_REDIS_TOKEN = 'token'
    process.env.AUTH_JWT_SECRET = 'x'.repeat(64)
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it('is configured with the published ceilings', () => {
    buildContext('otp-request', anonymous)

    expect(configured.get('rl:otp-request:10m')).toEqual({ tokens: 60, window: '10 m' })
    expect(configured.get('rl:otp-request:1d')).toEqual({ tokens: 300, window: '1 d' })
    expect(configured.get('rl:otp-verify:10m')).toEqual({ tokens: 120, window: '10 m' })
    expect(configured.get('rl:public-lookup:1m')).toEqual({ tokens: 120, window: '1 m' })
    expect(configured.get('rl:anon-minute')).toEqual({ tokens: 300, window: '1 m' })
  })

  it('charges an allowed sign-in code request against every tier, shortest window first', async () => {
    const { guard, context, response } = buildContext('otp-request', anonymous)

    await expect(guard.canActivate(context)).resolves.toBe(true)

    expect(limitCalls).toEqual([
      { prefix: 'rl:write', identifier: 'anon:203.0.113.9' },
      { prefix: 'rl:anon-minute', identifier: 'anon:203.0.113.9' },
      { prefix: 'rl:otp-request:10m', identifier: 'anon:203.0.113.9' },
      { prefix: 'rl:otp-request:1d', identifier: 'anon:203.0.113.9' },
    ])
    // Headers keep describing the per-second tier (5 writes a second).
    expect(response.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '4')
    expect(response.setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything())
  })

  it('does not spend the 10-minute or daily allowance on a burst the per-second tier refuses', async () => {
    blockedPrefixes.add('rl:write')
    const { guard, context, response } = buildContext('otp-request', anonymous)

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitExceededError)

    expect(prefixes()).toEqual(['rl:write'])
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '1')
  })

  it('does not spend the daily allowance once the 10-minute ceiling refuses', async () => {
    blockedPrefixes.add('rl:otp-request:10m')
    const { guard, context, response } = buildContext('otp-request', anonymous)

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitExceededError)

    expect(prefixes()).not.toContain('rl:otp-request:1d')
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '600')
    expect(response.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '0')
    expect(response.setHeader).toHaveBeenCalledWith('X-RateLimit-Reset', String(NOW + 600_000))
  })

  it('tells the client to wait until the daily ceiling resets when that is what refused', async () => {
    blockedPrefixes.add('rl:otp-request:1d')
    const { guard, context, response } = buildContext('otp-request', anonymous)

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitExceededError)
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '86400')
  })

  it('keys the per-address ceilings on the address even when the caller is signed in', async () => {
    const token = signSessionToken('user-1')
    const { guard, context } = buildContext('otp-verify', {
      ...anonymous,
      headers: { authorization: `Bearer ${token}` },
    })

    await guard.canActivate(context)

    expect(limitCalls).toEqual([
      { prefix: 'rl:write', identifier: 'user:user-1' },
      { prefix: 'rl:otp-verify:10m', identifier: 'anon:203.0.113.9' },
    ])
  })

  it('keeps a caller with a forged token in the anonymous tier', async () => {
    const { guard, context } = buildContext(undefined, {
      method: 'GET',
      ip: '203.0.113.9',
      headers: { authorization: 'Bearer not.a.real-token' },
    })

    await guard.canActivate(context)

    expect(limitCalls).toEqual([
      { prefix: 'rl:read', identifier: 'anon:203.0.113.9' },
      { prefix: 'rl:anon-minute', identifier: 'anon:203.0.113.9' },
    ])
  })

  it('caps invite lookups per address on top of the read tier', async () => {
    const { guard, context } = buildContext('public-lookup', { method: 'GET', ip: '203.0.113.9' })

    await guard.canActivate(context)

    expect(prefixes()).toEqual(['rl:read', 'rl:anon-minute', 'rl:public-lookup:1m'])
  })

  it('refuses ordinary unauthenticated requests once the per-minute ceiling is spent', async () => {
    blockedPrefixes.add('rl:anon-minute')
    const { guard, context, response } = buildContext(undefined, { method: 'GET', ip: '203.0.113.9' })

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitExceededError)
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '60')
  })

  it('leaves signed-in callers on their per-user bucket only', async () => {
    const { guard, context, response } = buildContext(undefined, {
      method: 'GET',
      user: { id: 'user-1' },
      ip: '203.0.113.9',
    })

    await expect(guard.canActivate(context)).resolves.toBe(true)
    expect(limitCalls).toEqual([{ prefix: 'rl:read', identifier: 'user:user-1' }])
    expect(response.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '19')
  })

  it('counts an IPv6 caller by its /64 network, so rotating addresses share one allowance', async () => {
    const first = buildContext('otp-request', { method: 'POST', ip: '2a02:8109:ad01:a400::1' })
    await first.guard.canActivate(first.context)
    const second = buildContext('otp-request', {
      method: 'POST',
      ip: '2a02:8109:ad01:a400:dead:beef:0:42',
    })
    await second.guard.canActivate(second.context)

    const identifiers = new Set(limitCalls.map((call) => call.identifier))
    expect([...identifiers]).toEqual(['anon:2a02:8109:ad01:a400::/64'])
  })

  describe('when the rate-limit store is unavailable', () => {
    it('lets the request through instead of failing it', async () => {
      failingPrefixes.add('rl:write')
      failingPrefixes.add('rl:anon-minute')
      failingPrefixes.add('rl:otp-request:10m')
      failingPrefixes.add('rl:otp-request:1d')
      const { guard, context } = buildContext('otp-request', anonymous)

      await expect(guard.canActivate(context)).resolves.toBe(true)
      expect((guard as any).logger.error).toHaveBeenCalledTimes(1)
    })

    it('still enforces the limiters that do answer', async () => {
      failingPrefixes.add('rl:write')
      blockedPrefixes.add('rl:otp-request:10m')
      const { guard, context } = buildContext('otp-request', anonymous)

      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitExceededError)
    })

    it('gives up on a hanging store after a short wait', async () => {
      jest.useFakeTimers()
      hangingPrefixes.add('rl:read')
      const { guard, context } = buildContext(undefined, {
        method: 'GET',
        user: { id: 'user-1' },
        ip: '203.0.113.9',
      })

      const outcome = guard.canActivate(context)
      await jest.advanceTimersByTimeAsync(1500)

      await expect(outcome).resolves.toBe(true)
    })
  })

  describe('club claims keep their two independent ceilings', () => {
    it('refuses when either the address or the user ceiling is spent', async () => {
      blockedPrefixes.add('rl:club-claim-user')
      const { guard, context, response } = buildContext('club-claim', {
        method: 'POST',
        user: { id: 'user-1' },
        ip: '203.0.113.9',
      })

      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(RateLimitExceededError)
      expect(limitCalls).toEqual([
        { prefix: 'rl:club-claim-ip', identifier: 'anon:203.0.113.9' },
        { prefix: 'rl:club-claim-user', identifier: 'user:user-1' },
      ])
      expect(response.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '0')
    })
  })
})

describe('rateLimitAddressKey', () => {
  it('uses an IPv4 address as is', () => {
    expect(rateLimitAddressKey('203.0.113.9')).toBe('203.0.113.9')
  })

  it('unwraps an IPv4 address written in IPv6 form', () => {
    expect(rateLimitAddressKey('::ffff:203.0.113.9')).toBe('203.0.113.9')
  })

  it('reduces an IPv6 address to its /64 network however it is written', () => {
    const expected = '2001:db8:0:1::/64'
    expect(rateLimitAddressKey('2001:db8:0:1::5')).toBe(expected)
    expect(rateLimitAddressKey('2001:0DB8:0000:0001:aaaa:bbbb:cccc:dddd')).toBe(expected)
    expect(rateLimitAddressKey('2001:db8:0:1:0:0:0:1%eth0')).toBe(expected)
  })

  it('keeps different /64 networks apart', () => {
    expect(rateLimitAddressKey('2001:db8:0:1::5')).not.toBe(rateLimitAddressKey('2001:db8:0:2::5'))
  })

  it('leaves the fallback label untouched', () => {
    expect(rateLimitAddressKey('anonymous')).toBe('anonymous')
  })
})
