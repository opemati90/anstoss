import { CanActivate, ExecutionContext, Injectable, Logger, SetMetadata } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'
import { RateLimitExceededError, RATE_LIMIT } from '@anstoss/shared'
import { timingSafeEqual } from 'node:crypto'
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
  const candidate =
    resolveClientAddress(request.headers) ||
    request.ip ||
    request.socket?.remoteAddress ||
    'anonymous'

  return `anon:${rateLimitAddressKey(String(candidate))}`
}

/**
 * The real caller's address, taken only from sources that cannot be forged.
 *
 * 1. Railway's edge sets X-Real-IP itself, so on Railway it is the address
 *    that connected to the edge.
 * 2. When that address is one of Cloudflare's, the request came through our
 *    Cloudflare zone and the caller is in CF-Connecting-IP. A caller hitting
 *    Railway directly cannot use this: their X-Real-IP is their own address,
 *    not Cloudflare's, so a CF-Connecting-IP they send is ignored.
 * 3. The admin console proxies sign-in for every admin from one server. It
 *    forwards the visitor's address together with a shared secret; without
 *    the secret the forwarded address is ignored.
 */
export function resolveClientAddress(
  headers: Record<string, string | string[] | undefined> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!env.RAILWAY_ENVIRONMENT_ID) return undefined
  const edgeAddress = validAddress(readHeader(headers, 'x-real-ip'))
  if (!edgeAddress) return undefined

  const proxyKey = (env.ADMIN_PROXY_KEY ?? '').trim()
  const presentedKey = readHeader(headers, 'x-anstoss-proxy-key') ?? ''
  if (proxyKey.length >= 32 && safeEqual(presentedKey, proxyKey)) {
    const forwarded = validAddress(readHeader(headers, 'x-anstoss-proxy-client-ip'))
    if (forwarded) return forwarded
  }

  if (isCloudflareAddress(edgeAddress)) {
    return validAddress(readHeader(headers, 'cf-connecting-ip')) ?? edgeAddress
  }
  return edgeAddress
}

function validAddress(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && isIP(trimmed) ? trimmed : undefined
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Cloudflare's published edge ranges (https://www.cloudflare.com/ips/). */
const CLOUDFLARE_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ['173.245.48.0', 20],
  ['103.21.244.0', 22],
  ['103.22.200.0', 22],
  ['103.31.4.0', 22],
  ['141.101.64.0', 18],
  ['108.162.192.0', 18],
  ['190.93.240.0', 20],
  ['188.114.96.0', 20],
  ['197.234.240.0', 22],
  ['198.41.128.0', 17],
  ['162.158.0.0', 15],
  ['104.16.0.0', 13],
  ['104.24.0.0', 14],
  ['172.64.0.0', 13],
  ['131.0.72.0', 22],
]
const CLOUDFLARE_IPV6_RANGES: ReadonlyArray<readonly [string, number]> = [
  ['2400:cb00::', 32],
  ['2606:4700::', 32],
  ['2803:f800::', 32],
  ['2405:b500::', 32],
  ['2405:8100::', 32],
  ['2a06:98c0::', 29],
  ['2c0f:f248::', 32],
]

export function isCloudflareAddress(address: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address.trim())
  const value = mapped ? mapped[1] : address.trim()
  if (isIP(value) === 4) {
    const bits = ipv4ToBits(value)
    return CLOUDFLARE_IPV4_RANGES.some(([base, prefix]) => bits.startsWith(ipv4ToBits(base).slice(0, prefix)))
  }
  if (isIP(value) === 6) {
    const bits = ipv6ToBits(value)
    return CLOUDFLARE_IPV6_RANGES.some(([base, prefix]) => bits.startsWith(ipv6ToBits(base).slice(0, prefix)))
  }
  return false
}

function ipv4ToBits(address: string): string {
  return address
    .split('.')
    .map((octet) => Number(octet).toString(2).padStart(8, '0'))
    .join('')
}

function ipv6Groups(address: string): string[] {
  const raw = address.trim().toLowerCase().replace(/%.*$/, '')
  const [head, tail] = raw.split('::')
  const leading = head ? head.split(':') : []
  const trailing = tail ? tail.split(':') : []
  return raw.includes('::')
    ? [...leading, ...Array(Math.max(0, 8 - leading.length - trailing.length)).fill('0'), ...trailing]
    : leading
}

function ipv6ToBits(address: string): string {
  return ipv6Groups(address)
    .slice(0, 8)
    .map((group) => parseInt(group || '0', 16).toString(2).padStart(16, '0'))
    .join('')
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
  const groups = ipv6Groups(raw)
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
