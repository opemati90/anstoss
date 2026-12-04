import { ChatGateway } from './chat.gateway'

function gatewayWithRedis(redis: unknown) {
  const gateway = new ChatGateway(
    {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never, {} as never,
  )
  ;(gateway as any).rateLimitRedis = redis
  return gateway
}

/** A minimal in-memory stand-in for the two commands the throttle uses. */
function fakeRedis() {
  const store = new Map<string, { value: number; hasExpiry: boolean }>()
  const commands: string[][] = []
  return {
    store,
    commands,
    multi() {
      const queued: Array<() => [null, unknown]> = []
      const pipeline = {
        set(key: string, value: number, px: string, ttl: number, nx: string) {
          commands.push(['SET', key, String(value), px, String(ttl), nx])
          queued.push(() => {
            if (!store.has(key)) store.set(key, { value, hasExpiry: true })
            return [null, 'OK']
          })
          return pipeline
        },
        incr(key: string) {
          commands.push(['INCR', key])
          queued.push(() => {
            const entry = store.get(key) ?? { value: 0, hasExpiry: false }
            entry.value += 1
            store.set(key, entry)
            return [null, entry.value]
          })
          return pipeline
        },
        exec: async () => queued.map((run) => run()),
      }
      return pipeline
    },
  }
}

// Regression: ISSUE-009 — Redis errors made Socket.IO message limits fail open.
describe('ChatGateway rate-limit fallback', () => {
  it('still limits repeated messages when Redis is unavailable', async () => {
    const gateway = gatewayWithRedis({
      multi: () => {
        throw new Error('redis down')
      },
    })

    for (let index = 0; index < 60; index += 1) {
      await expect((gateway as any).isChatRateLimited('user-1')).resolves.toBe(false)
    }
    await expect((gateway as any).isChatRateLimited('user-1')).resolves.toBe(true)
  })
})

describe('ChatGateway per-user throttles', () => {
  it('gives every counter an expiry in the same transaction that counts it', async () => {
    const redis = fakeRedis()
    const gateway = gatewayWithRedis(redis)

    await (gateway as any).isChatRateLimited('user-1', 'history')

    expect(redis.commands).toEqual([
      ['SET', 'chat:rate:history:user-1', '0', 'PX', '60000', 'NX'],
      ['INCR', 'chat:rate:history:user-1'],
    ])
    // A counter without an expiry would lock the user out of history for good.
    expect(redis.store.get('chat:rate:history:user-1')).toEqual({ value: 1, hasExpiry: true })
  })

  it.each([
    ['search', 30],
    ['history', 120],
    ['dm', 30],
    ['channel', 60],
    ['control', 300],
  ] as const)('allows %s up to %d a minute and refuses the next one', async (kind, limit) => {
    const gateway = gatewayWithRedis(fakeRedis())

    for (let index = 0; index < limit; index += 1) {
      await expect((gateway as any).isChatRateLimited('user-1', kind)).resolves.toBe(false)
    }
    await expect((gateway as any).isChatRateLimited('user-1', kind)).resolves.toBe(true)
  })

  it('counts search and history separately, and each user separately', async () => {
    const gateway = gatewayWithRedis(fakeRedis())
    for (let index = 0; index < 31; index += 1) {
      await (gateway as any).isChatRateLimited('user-1', 'search')
    }

    await expect((gateway as any).isChatRateLimited('user-1', 'history')).resolves.toBe(false)
    await expect((gateway as any).isChatRateLimited('user-2', 'search')).resolves.toBe(false)
  })
})
