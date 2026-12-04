import { isCloudflareAddress, resolveClientAddress } from './rate-limit.guard'

const onRailway = { RAILWAY_ENVIRONMENT_ID: 'env-1' } as NodeJS.ProcessEnv
const PROXY_KEY = 'k'.repeat(48)

describe('resolveClientAddress', () => {
  it('trusts nothing outside Railway, so local callers cannot pick their bucket', () => {
    expect(resolveClientAddress({ 'x-real-ip': '203.0.113.9' }, {})).toBeUndefined()
  })

  it('uses the address Railway saw for a direct caller', () => {
    expect(resolveClientAddress({ 'x-real-ip': '203.0.113.9' }, onRailway)).toBe('203.0.113.9')
  })

  it('uses the visitor address Cloudflare reports when the request came through Cloudflare', () => {
    expect(
      resolveClientAddress(
        { 'x-real-ip': '172.67.203.83', 'cf-connecting-ip': '2a02:8109:ad01:a400::1' },
        onRailway,
      ),
    ).toBe('2a02:8109:ad01:a400::1')
  })

  it('ignores CF-Connecting-IP from a caller that did not come through Cloudflare', () => {
    // Hitting the Railway domain directly and claiming to be someone else.
    expect(
      resolveClientAddress(
        { 'x-real-ip': '203.0.113.9', 'cf-connecting-ip': '198.51.100.77' },
        onRailway,
      ),
    ).toBe('203.0.113.9')
  })

  it('falls back to the Cloudflare address when Cloudflare sent no usable visitor address', () => {
    expect(
      resolveClientAddress({ 'x-real-ip': '104.21.22.69', 'cf-connecting-ip': 'nonsense' }, onRailway),
    ).toBe('104.21.22.69')
  })

  describe('admin console proxy', () => {
    const env = { ...onRailway, ADMIN_PROXY_KEY: PROXY_KEY } as NodeJS.ProcessEnv

    it('counts each admin visitor separately when the proxy presents the shared secret', () => {
      expect(
        resolveClientAddress(
          {
            'x-real-ip': '10.250.0.4',
            'x-anstoss-proxy-key': PROXY_KEY,
            'x-anstoss-proxy-client-ip': '198.51.100.77',
          },
          env,
        ),
      ).toBe('198.51.100.77')
    })

    it('ignores a forwarded address without the right secret', () => {
      for (const key of [undefined, '', 'wrong', PROXY_KEY.slice(1)]) {
        expect(
          resolveClientAddress(
            {
              'x-real-ip': '203.0.113.9',
              'x-anstoss-proxy-key': key,
              'x-anstoss-proxy-client-ip': '198.51.100.77',
            },
            env,
          ),
        ).toBe('203.0.113.9')
      }
    })

    it('ignores the proxy headers entirely when no secret is configured or it is too short', () => {
      for (const configured of [undefined, '', 'short']) {
        expect(
          resolveClientAddress(
            {
              'x-real-ip': '203.0.113.9',
              'x-anstoss-proxy-key': configured ?? '',
              'x-anstoss-proxy-client-ip': '198.51.100.77',
            },
            { ...onRailway, ADMIN_PROXY_KEY: configured } as NodeJS.ProcessEnv,
          ),
        ).toBe('203.0.113.9')
      }
    })

    it('ignores a forwarded value that is not an address', () => {
      expect(
        resolveClientAddress(
          {
            'x-real-ip': '203.0.113.9',
            'x-anstoss-proxy-key': PROXY_KEY,
            'x-anstoss-proxy-client-ip': 'user:someone-else',
          },
          env,
        ),
      ).toBe('203.0.113.9')
    })
  })
})

describe('isCloudflareAddress', () => {
  it.each(['172.67.203.83', '104.21.22.69', '162.158.1.1', '173.245.48.1', '2606:4700::6810:1', '2a06:98c7::1', '::ffff:104.16.0.1'])(
    'recognises %s',
    (address) => expect(isCloudflareAddress(address)).toBe(true),
  )

  it.each(['203.0.113.9', '95.91.210.220', '104.32.0.1', '172.72.0.1', '2a02:8109:ad01:a400::1', '2a06:98c8::1', 'not-an-address'])(
    'rejects %s',
    (address) => expect(isCloudflareAddress(address)).toBe(false),
  )
})
