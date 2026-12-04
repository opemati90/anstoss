import { CanActivate, ExecutionContext, Injectable, Logger, SetMetadata } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { RateLimitExceededError, RATE_LIMIT } from '@anstoss/shared'
import { isIP } from 'node:net'
import { verifySessionToken } from '../auth/otp/jwt.util'

export const RATE_LIMIT_KEY = 'rateLimit'

export type RateLimitType =
  | 'read'
  | 'write'
  | 'admin-login'
  | 'club-claim'
  | 'invite-campaign'
  | 'invite-redeem'
  | 'bank-import'
  | 'member-search'
  | 'join-request'
  | 'dm-message'
  | 'channel-message'
  | 'ownership-challenge'
  | 'otp-request'
  | 'otp-verify'
  | 'public-lookup'

type RateLimitWindow = Parameters<typeof Ratelimit.slidingWindow>[1]

/**
 * Per-IP ceilings layered on top of the per-second read/write tier for the
 * unauthenticated surface. The per-second tier alone lets one address send
 * 5 sign-in emails a second around the clock (the per-email cap does not help
 * when every request names a different address), or walk invite codes at 20
 * lookups a second. Sized so a whole squad onboarding from one clubhouse
 * Wi-Fi address still fits comfortably.
 */
const IP_WINDOW_POLICIES: Partial<
  Record<RateLimitType, { base: 'read' | 'write'; windows: Array<[number, RateLimitWindow]> }>
> = {
  'otp-request': {
    base: 'write',
    windows: [
      [60, '10 m'],
      [300, '1 d'],
    ],
  },
  'otp-verify': { base: 'write', windows: [[120, '10 m']] },
  'public-lookup': { base: 'read', windows: [[120, '1 m']] },
}

/** Sustained ceiling for callers without a valid session, per IP address. */
export const ANONYMOUS_REQUESTS_PER_MINUTE = 300

/**
 * Decorator: mark an endpoint as read or write for rate limiting.
 * Defaults to 'read' if not specified.
 *
 * Usage:
 *   @RateLimit('write')
 *   @Post('events')
 *   createEvent() { ... }
 */
export const RateLimit = (type: RateLimitType) => SetMetadata(RATE_LIMIT_KEY, type)

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name)
  private readLimiter: Ratelimit | null = null
  private writeLimiter: Ratelimit | null = null
  private readonly policyLimiters = new Map<RateLimitType, Ratelimit>()
  private clubClaimUserLimiter: Ratelimit | null = null
  private clubClaimIpLimiter: Ratelimit | null = null
  private anonymousSustainedLimiter: Ratelimit | null = null
  private readonly ipWindowLimiters = new Map<RateLimitType, Ratelimit[]>()
  private lastStoreFailureLogAt = 0

  constructor(private readonly reflector: Reflector) {
    const redisUrl = process.env.UPSTASH_REDIS_URL?.trim()
    const redisToken = process.env.UPSTASH_REDIS_TOKEN?.trim()

    if (!redisUrl || !redisToken) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('UPSTASH_REDIS_URL and UPSTASH_REDIS_TOKEN are required in production')
      }

      this.logger.warn(
        'UPSTASH_REDIS_URL/TOKEN not set — rate limiting disabled for local development',
      )
      return
    }

    const redis = new Redis({
      url: redisUrl,
      token: redisToken,
    })

    this.readLimiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(RATE_LIMIT.READS_PER_SECOND, '1 s'),
      prefix: 'rl:read',
    })

    this.writeLimiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(RATE_LIMIT.WRITES_PER_SECOND, '1 s'),
      prefix: 'rl:write',
    })
    this.clubClaimUserLimiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(3, '1 d'),
      prefix: 'rl:club-claim-user',
    })
    this.clubClaimIpLimiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(10, '1 d'),
      prefix: 'rl:club-claim-ip',
    })
    this.anonymousSustainedLimiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(ANONYMOUS_REQUESTS_PER_MINUTE, '1 m'),
      prefix: 'rl:anon-minute',
    })
    for (const [type, policy] of Object.entries(IP_WINDOW_POLICIES)) {
      this.ipWindowLimiters.set(
        type as RateLimitType,
        policy.windows.map(
          ([tokens, window]) =>
            new Ratelimit({
              redis,
              limiter: Ratelimit.slidingWindow(tokens, window),
              prefix: `rl:${type}:${window.replace(' ', '')}`,
            }),
        ),
      )
    }
    this.policyLimiters.set(
      'admin-login',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, '15 m'),
        prefix: 'rl:admin-login',
      }),
    )
    this.policyLimiters.set(
      'invite-campaign',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, '1 h'),
        prefix: 'rl:invite-campaign',
      }),
    )
    this.policyLimiters.set(
      'invite-redeem',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, '1 m'),
        prefix: 'rl:invite-redeem',
      }),
    )
    this.policyLimiters.set(
      'bank-import',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, '1 h'),
        prefix: 'rl:bank-import',
      }),
    )
    this.policyLimiters.set(
      'member-search',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(30, '1 m'),
        prefix: 'rl:member-search',
      }),
    )
    this.policyLimiters.set(
      'join-request',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(5, '1 d'),
        prefix: 'rl:join-request',
      }),
    )
    this.policyLimiters.set(
      'dm-message',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(30, '1 m'),
        prefix: 'rl:dm-message',
      }),
    )
    this.policyLimiters.set(
      'channel-message',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(60, '1 m'),
        prefix: 'rl:channel-message',
      }),
    )
    this.policyLimiters.set(
      'ownership-challenge',
      new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(10, '1 h'),
        prefix: 'rl:ownership-challenge',
      }),
    )
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest()

    const type =
      this.reflector.getAllAndOverride<RateLimitType | undefined>(RATE_LIMIT_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) || inferRateLimitTypeFromMethod(request.method)

    if (type === 'club-claim' && this.clubClaimUserLimiter && this.clubClaimIpLimiter) {
      const userIdentifier = getRateLimitIdentifier(request)
      const attempts = [this.check(this.clubClaimIpLimiter, getIpRateLimitIdentifier(request))]
      if (userIdentifier.startsWith('user:')) {
        attempts.push(this.check(this.clubClaimUserLimiter, userIdentifier))
      }
      const results = (await Promise.all(attempts)).filter(isLimitResult)
      return results.length > 0 ? applyRateLimitResults(context, results) : true
    }

    const baseType = IP_WINDOW_POLICIES[type]?.base ?? type
    const limiter =
      this.policyLimiters.get(baseType) ??
      (baseType === 'write' ? this.writeLimiter : this.readLimiter)
    if (!limiter) {
      return true
    }
    const callerIdentifier = getRateLimitIdentifier(request)
    const identifier =
      type === 'invite-redeem'
        ? getIpRateLimitIdentifier(request)
        : type === 'invite-campaign'
          ? getClubRateLimitIdentifier(request)
          : callerIdentifier

    // Checked in order, shortest window first, stopping at the first refusal.
    // A burst that the per-second tier already refuses must not also spend the
    // address's 10-minute or daily allowance: on a shared connection that
    // would let one device lock everyone else out of sign-in for the day.
    const ipIdentifier = getIpRateLimitIdentifier(request)
    const steps: Array<[Ratelimit, string]> = [[limiter, identifier]]
    // Signed-in callers already have their own per-user bucket. Everyone else
    // shares the small unauthenticated surface, so cap it per address too.
    if (this.anonymousSustainedLimiter && callerIdentifier.startsWith('anon:')) {
      steps.push([this.anonymousSustainedLimiter, ipIdentifier])
    }
    for (const ipLimiter of this.ipWindowLimiters.get(type) ?? []) {
      steps.push([ipLimiter, ipIdentifier])
    }

    const response = context.switchToHttp().getResponse()
    let primary: LimitResult | null = null
    for (const [stepLimiter, stepIdentifier] of steps) {
      const result = await this.check(stepLimiter, stepIdentifier)
      if (!result) continue
      primary ??= result
      if (!result.success) {
        const retryAfterSeconds = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000))
        response.setHeader('X-RateLimit-Remaining', '0')
        response.setHeader('X-RateLimit-Reset', result.reset.toString())
        response.setHeader('Retry-After', retryAfterSeconds.toString())
        throw new RateLimitExceededError(`Rate limit exceeded. Try again in ${retryAfterSeconds}s`)
      }
    }
    // The headers describe the per-second tier, as they always have.
    if (primary) {
      response.setHeader('X-RateLimit-Remaining', primary.remaining.toString())
      response.setHeader('X-RateLimit-Reset', primary.reset.toString())
    }
    return true
  }

  /**
   * One limiter call. Returns null when the rate-limit store cannot answer in
   * time: the API then lets the request through. Refusing every request,
   * sign-in and health checks included, because a cache is slow would turn a
   * small outage elsewhere into a full one here.
   */
  private async check(limiter: Ratelimit, identifier: string): Promise<LimitResult | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        limiter.limit(identifier),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('rate-limit store timed out')),
            RATE_LIMIT_STORE_TIMEOUT_MS,
          )
        }),
      ])
    } catch (error) {
      const now = Date.now()
      if (now - this.lastStoreFailureLogAt > 60_000) {
        this.lastStoreFailureLogAt = now
        this.logger.error(
          `Rate-limit store unavailable; requests are passing unthrottled: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

type LimitResult = { success: boolean; remaining: number; reset: number }

function isLimitResult(value: LimitResult | null): value is LimitResult {
  return value !== null
}

/** How long one rate-limit lookup may take before the request is let through. */
const RATE_LIMIT_STORE_TIMEOUT_MS = 1500

export function getClubRateLimitIdentifier(request: {
  params?: { clubId?: string }
  user?: { id?: string }
  headers?: Record<string, string | string[] | undefined>
  ip?: string
  socket?: { remoteAddress?: string }
}) {
  const clubId = request.params?.clubId?.trim()
  return clubId ? `club:${clubId}` : getRateLimitIdentifier(request)
}

function applyRateLimitResults(context: ExecutionContext, results: LimitResult[]) {
  const remaining = Math.min(...results.map((result) => result.remaining))
  const reset = Math.max(...results.map((result) => result.reset))
  const response = context.switchToHttp().getResponse()
  response.setHeader('X-RateLimit-Remaining', remaining.toString())
  response.setHeader('X-RateLimit-Reset', reset.toString())
  if (results.some((result) => !result.success)) {
    const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000))
    response.setHeader('Retry-After', retryAfterSeconds.toString())
    throw new RateLimitExceededError(`Rate limit exceeded. Try again in ${retryAfterSeconds}s`)
  }
  return true
}

export function getRateLimitIdentifier(request: {
  user?: { id?: string }
  headers?: Record<string, string | string[] | undefined>
  ip?: string
  socket?: { remoteAddress?: string }
}) {
  const userId = request.user?.id
  if (userId) {
    return `user:${userId}`
  }

  // APP_GUARDs run before controller-scoped authentication guards. Verify a
  // valid session token here so authenticated callers receive a real per-user
  // bucket instead of sharing the anonymous IP bucket with everyone behind
  // the same carrier/NAT. Invalid/expired tokens fall through to the IP tier;
  // the auth guard still returns the eventual 401.
  const authorization = readHeader(request.headers, 'authorization')
  if (authorization?.startsWith('Bearer ')) {
    try {
      const claims = verifySessionToken(authorization.slice(7))
      return `user:${claims.sub}`
    } catch {
      // Treat unverifiable credentials as anonymous for rate limiting.
    }
  }

  // Railway documents X-Real-IP as the original client address. `req.ip` with
  // trust-proxy=1 resolves to a changing internal Railway hop in production,
  // which creates a fresh bucket across requests. Only trust X-Real-IP when
  // Railway's deployment metadata is present; local/direct callers cannot opt
  // into this path by spoofing a header.
  return getIpRateLimitIdentifier(request)
}

export function getIpRateLimitIdentifier(request: {
  headers?: Record<string, string | string[] | undefined>
  ip?: string
  socket?: { remoteAddress?: string }
}) {
  const railwayRealIp = process.env.RAILWAY_ENVIRONMENT_ID
    ? readHeader(request.headers, 'x-real-ip')
    : undefined
  const candidate =
    (railwayRealIp && isIP(railwayRealIp) ? railwayRealIp : undefined) ||
    request.ip ||
    request.socket?.remoteAddress ||
    'anonymous'

  return `anon:${rateLimitAddressKey(String(candidate))}`
}

/**
 * The address a limit is counted against. IPv4 is used as is. An IPv6 caller
 * is counted by its /64 network: a home or mobile line is handed a whole /64,
 * so counting single addresses would give that one line a fresh allowance on
 * every request.
 */
export function rateLimitAddressKey(address: string): string {
  const raw = address.trim().toLowerCase().replace(/%.*$/, '')
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw)
  if (mapped) return mapped[1]
  if (isIP(raw) !== 6) return raw
  const [head, tail] = raw.split('::')
  const leading = head ? head.split(':') : []
  const trailing = tail ? tail.split(':') : []
  const groups = raw.includes('::')
    ? [...leading, ...Array(Math.max(0, 8 - leading.length - trailing.length)).fill('0'), ...trailing]
    : leading
  const network = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, ''))
  return `${network.join(':')}::/64`
}

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

export function inferRateLimitTypeFromMethod(method: unknown): RateLimitType {
  const normalized = typeof method === 'string' ? method.toUpperCase() : 'GET'
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(normalized) ? 'write' : 'read'
}
