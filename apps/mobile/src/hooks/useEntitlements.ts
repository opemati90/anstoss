import { paidPlansEnabled } from '../config/paidPlans'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError } from '../api/client'
import { useAuth } from '../context/AuthContext'

export type EntitlementsResponse = {
  clubId: string
  plan: 'FOUNDATION' | 'PREMIUM'
  tier: 'FREE' | 'PRO' | 'SCALE'
  limits: { teams: number; players: number }
  usage: { teams: number; players: number }
  features: string[]
  compliance?: {
    status: 'OVER_QUOTA' | 'RESOLVED'
    excessTeams: number
    excessPlayers: number
    remediationEndsAt: string
  } | null
}

const STALE_MS = 5 * 60 * 1000
const cache = new Map<string, { data: EntitlementsResponse; fetchedAt: number }>()

const FREE_LIMITS = { teams: 1, players: 30 }
const CORE_CLUB_FEATURES = [
  'contribution_intake',
  'staff_chat',
  'club_player_search',
  'official_team_pages',
]

function safeUseAuth(): { activeClub: { club: { id: string } } | null } {
  try {
    return useAuth()
  } catch {
    // Tests / stories that render gated components without an
    // AuthProvider get a null club — entitlements remain in default
    // FOUNDATION state. Avoids forcing every test to wrap providers.
    return { activeClub: null }
  }
}

export function useEntitlements() {
  const { activeClub } = safeUseAuth()
  const clubId = activeClub?.club.id ?? null
  const [data, setData] = useState<EntitlementsResponse | null>(
    clubId ? (cache.get(clubId)?.data ?? null) : null,
  )
  const [loading, setLoading] = useState(Boolean(clubId && !cache.has(clubId)))
  const [error, setError] = useState<Error | null>(null)
  const inflightRef = useRef<string | null>(null)

  const refresh = useCallback(async () => {
    if (!clubId) return null
    if (inflightRef.current === clubId) return null
    inflightRef.current = clubId
    setLoading(true)
    setError(null)
    try {
      const raw = await api<EntitlementsResponse>(`/clubs/${clubId}/billing/entitlements`)
      const fresh: EntitlementsResponse = {
        clubId: raw?.clubId ?? clubId,
        plan: raw?.plan ?? 'FOUNDATION',
        tier: raw?.tier ?? 'FREE',
        limits: raw?.limits ?? FREE_LIMITS,
        usage: raw?.usage ?? { teams: 0, players: 0 },
        features: Array.isArray(raw?.features) ? raw.features : [],
        compliance: raw?.compliance ?? null,
      }
      cache.set(clubId, { data: fresh, fetchedAt: Date.now() })
      setData(fresh)
      return fresh
    } catch (err) {
      // 403/404 — treat as FOUNDATION so the app falls back to free-tier
      // gating instead of crashing the screen.
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        const fallback: EntitlementsResponse = {
          clubId,
          plan: 'FOUNDATION',
          tier: 'FREE',
          limits: FREE_LIMITS,
          usage: { teams: 0, players: 0 },
          features: CORE_CLUB_FEATURES,
        }
        cache.set(clubId, { data: fallback, fetchedAt: Date.now() })
        setData(fallback)
        return fallback
      }
      setError(err instanceof Error ? err : new Error('Could not load entitlements'))
      return null
    } finally {
      inflightRef.current = null
      setLoading(false)
    }
  }, [clubId])

  useEffect(() => {
    if (!clubId) {
      setData(null)
      setLoading(false)
      setError(null)
      return
    }
    const cached = cache.get(clubId)
    if (cached && Date.now() - cached.fetchedAt < STALE_MS) {
      setData(cached.data)
      setLoading(false)
      setError(null)
      return
    }
    setData(null)
    setLoading(true)
    void refresh()
  }, [clubId, refresh])

  const has = useCallback(
    (feature: string) =>
      // Free launch: nothing is gated, whatever an older server reports.
      !paidPlansEnabled() ||
      Boolean(Array.isArray(data?.features) && data.features.includes(feature)),
    [data],
  )
  const isPremium = data?.plan === 'PREMIUM'

  return useMemo(
    () => ({
      data,
      loading,
      error,
      isPremium,
      plan: data?.plan ?? 'FOUNDATION',
      features: data?.features ?? [],
      has,
      refresh,
    }),
    [data, loading, error, isPremium, has, refresh],
  )
}
