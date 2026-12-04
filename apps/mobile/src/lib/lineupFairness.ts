export type SquadPlayer = {
  userId: string
  name: string
  jerseyNumber: number | null
  position: 'GK' | 'DEF' | 'MID' | 'ATT'
  /** 0..1 — share of training/matches attended in last 8 weeks */
  attendance: number
  /** 0..1 — share of available minutes played this season */
  minutesShare: number
  /** true if currently injured / unavailable */
  unavailable: boolean
}

export type FormationSlot = {
  /** stable slot id — "GK", "LB1", "CM2", etc. */
  id: string
  position: 'GK' | 'DEF' | 'MID' | 'ATT'
  /** 0..1 — 0 = own goal line, 1 = halfway */
  depth: number
  /** 0..1 — left to right */
  lateral: number
}

/**
 * Slot layouts for the supported formations. Coords are home-team
 * perspective (depth=0 sits on the home goal line).
 */
const slot = (
  id: string,
  position: FormationSlot['position'],
  depth: number,
  lateral: number,
): FormationSlot => ({ id, position, depth, lateral })

const GOALKEEPER = slot('GK', 'GK', 0.05, 0.5)
const BACK_FOUR = [
  slot('LB', 'DEF', 0.22, 0.15),
  slot('LCB', 'DEF', 0.18, 0.38),
  slot('RCB', 'DEF', 0.18, 0.62),
  slot('RB', 'DEF', 0.22, 0.85),
]
const BACK_THREE = [
  slot('LCB', 'DEF', 0.2, 0.3),
  slot('CB', 'DEF', 0.18, 0.5),
  slot('RCB', 'DEF', 0.2, 0.7),
]
const BACK_FIVE = [
  slot('LWB', 'DEF', 0.25, 0.1),
  ...BACK_THREE,
  slot('RWB', 'DEF', 0.25, 0.9),
]

export const FORMATIONS: Record<string, FormationSlot[]> = {
  '4-4-2': [
    { id: 'GK', position: 'GK', depth: 0.05, lateral: 0.5 },
    { id: 'LB', position: 'DEF', depth: 0.22, lateral: 0.15 },
    { id: 'LCB', position: 'DEF', depth: 0.18, lateral: 0.38 },
    { id: 'RCB', position: 'DEF', depth: 0.18, lateral: 0.62 },
    { id: 'RB', position: 'DEF', depth: 0.22, lateral: 0.85 },
    { id: 'LM', position: 'MID', depth: 0.5, lateral: 0.15 },
    { id: 'LCM', position: 'MID', depth: 0.46, lateral: 0.4 },
    { id: 'RCM', position: 'MID', depth: 0.46, lateral: 0.6 },
    { id: 'RM', position: 'MID', depth: 0.5, lateral: 0.85 },
    { id: 'LST', position: 'ATT', depth: 0.78, lateral: 0.4 },
    { id: 'RST', position: 'ATT', depth: 0.78, lateral: 0.6 },
  ],
  '4-3-3': [
    { id: 'GK', position: 'GK', depth: 0.05, lateral: 0.5 },
    { id: 'LB', position: 'DEF', depth: 0.22, lateral: 0.15 },
    { id: 'LCB', position: 'DEF', depth: 0.18, lateral: 0.38 },
    { id: 'RCB', position: 'DEF', depth: 0.18, lateral: 0.62 },
    { id: 'RB', position: 'DEF', depth: 0.22, lateral: 0.85 },
    { id: 'CDM', position: 'MID', depth: 0.4, lateral: 0.5 },
    { id: 'LCM', position: 'MID', depth: 0.55, lateral: 0.32 },
    { id: 'RCM', position: 'MID', depth: 0.55, lateral: 0.68 },
    { id: 'LW', position: 'ATT', depth: 0.8, lateral: 0.15 },
    { id: 'ST', position: 'ATT', depth: 0.85, lateral: 0.5 },
    { id: 'RW', position: 'ATT', depth: 0.8, lateral: 0.85 },
  ],
  '4-2-3-1': [
    { id: 'GK', position: 'GK', depth: 0.05, lateral: 0.5 },
    { id: 'LB', position: 'DEF', depth: 0.22, lateral: 0.15 },
    { id: 'LCB', position: 'DEF', depth: 0.18, lateral: 0.38 },
    { id: 'RCB', position: 'DEF', depth: 0.18, lateral: 0.62 },
    { id: 'RB', position: 'DEF', depth: 0.22, lateral: 0.85 },
    { id: 'LDM', position: 'MID', depth: 0.4, lateral: 0.38 },
    { id: 'RDM', position: 'MID', depth: 0.4, lateral: 0.62 },
    { id: 'LAM', position: 'MID', depth: 0.62, lateral: 0.22 },
    { id: 'CAM', position: 'MID', depth: 0.65, lateral: 0.5 },
    { id: 'RAM', position: 'MID', depth: 0.62, lateral: 0.78 },
    { id: 'ST', position: 'ATT', depth: 0.85, lateral: 0.5 },
  ],
  '3-5-2': [
    { id: 'GK', position: 'GK', depth: 0.05, lateral: 0.5 },
    { id: 'LCB', position: 'DEF', depth: 0.2, lateral: 0.3 },
    { id: 'CB', position: 'DEF', depth: 0.18, lateral: 0.5 },
    { id: 'RCB', position: 'DEF', depth: 0.2, lateral: 0.7 },
    { id: 'LWB', position: 'MID', depth: 0.45, lateral: 0.12 },
    { id: 'LCM', position: 'MID', depth: 0.5, lateral: 0.36 },
    { id: 'CDM', position: 'MID', depth: 0.42, lateral: 0.5 },
    { id: 'RCM', position: 'MID', depth: 0.5, lateral: 0.64 },
    { id: 'RWB', position: 'MID', depth: 0.45, lateral: 0.88 },
    { id: 'LST', position: 'ATT', depth: 0.82, lateral: 0.4 },
    { id: 'RST', position: 'ATT', depth: 0.82, lateral: 0.6 },
  ],
  '5-3-2': [
    { id: 'GK', position: 'GK', depth: 0.05, lateral: 0.5 },
    { id: 'LWB', position: 'DEF', depth: 0.25, lateral: 0.1 },
    { id: 'LCB', position: 'DEF', depth: 0.2, lateral: 0.3 },
    { id: 'CB', position: 'DEF', depth: 0.18, lateral: 0.5 },
    { id: 'RCB', position: 'DEF', depth: 0.2, lateral: 0.7 },
    { id: 'RWB', position: 'DEF', depth: 0.25, lateral: 0.9 },
    { id: 'LCM', position: 'MID', depth: 0.5, lateral: 0.32 },
    { id: 'CM', position: 'MID', depth: 0.48, lateral: 0.5 },
    { id: 'RCM', position: 'MID', depth: 0.5, lateral: 0.68 },
    { id: 'LST', position: 'ATT', depth: 0.82, lateral: 0.4 },
    { id: 'RST', position: 'ATT', depth: 0.82, lateral: 0.6 },
  ],
  '4-1-4-1': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('CDM', 'MID', 0.37, 0.5),
    slot('LM', 'MID', 0.58, 0.13),
    slot('LCM', 'MID', 0.55, 0.37),
    slot('RCM', 'MID', 0.55, 0.63),
    slot('RM', 'MID', 0.58, 0.87),
    slot('ST', 'ATT', 0.85, 0.5),
  ],
  '4-4-1-1': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('LM', 'MID', 0.48, 0.15),
    slot('LCM', 'MID', 0.45, 0.4),
    slot('RCM', 'MID', 0.45, 0.6),
    slot('RM', 'MID', 0.48, 0.85),
    slot('CF', 'ATT', 0.68, 0.5),
    slot('ST', 'ATT', 0.86, 0.5),
  ],
  '4-1-2-1-2': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('CDM', 'MID', 0.36, 0.5),
    slot('LCM', 'MID', 0.5, 0.3),
    slot('RCM', 'MID', 0.5, 0.7),
    slot('CAM', 'MID', 0.64, 0.5),
    slot('LST', 'ATT', 0.84, 0.4),
    slot('RST', 'ATT', 0.84, 0.6),
  ],
  '4-2-2-2': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('LDM', 'MID', 0.4, 0.38),
    slot('RDM', 'MID', 0.4, 0.62),
    slot('LAM', 'MID', 0.62, 0.2),
    slot('RAM', 'MID', 0.62, 0.8),
    slot('LST', 'ATT', 0.84, 0.4),
    slot('RST', 'ATT', 0.84, 0.6),
  ],
  '4-5-1': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('LM', 'MID', 0.5, 0.12),
    slot('LCM', 'MID', 0.48, 0.32),
    slot('CM', 'MID', 0.45, 0.5),
    slot('RCM', 'MID', 0.48, 0.68),
    slot('RM', 'MID', 0.5, 0.88),
    slot('ST', 'ATT', 0.85, 0.5),
  ],
  '4-3-2-1': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('LCM', 'MID', 0.45, 0.3),
    slot('CM', 'MID', 0.42, 0.5),
    slot('RCM', 'MID', 0.45, 0.7),
    slot('LAM', 'ATT', 0.66, 0.35),
    slot('RAM', 'ATT', 0.66, 0.65),
    slot('ST', 'ATT', 0.86, 0.5),
  ],
  '4-6-0': [
    GOALKEEPER,
    ...BACK_FOUR,
    slot('LDM', 'MID', 0.38, 0.38),
    slot('RDM', 'MID', 0.38, 0.62),
    slot('LM', 'MID', 0.6, 0.12),
    slot('LAM', 'ATT', 0.66, 0.36),
    slot('RAM', 'ATT', 0.66, 0.64),
    slot('RM', 'MID', 0.6, 0.88),
  ],
  '3-4-3': [
    GOALKEEPER,
    ...BACK_THREE,
    slot('LM', 'MID', 0.48, 0.12),
    slot('LCM', 'MID', 0.45, 0.38),
    slot('RCM', 'MID', 0.45, 0.62),
    slot('RM', 'MID', 0.48, 0.88),
    slot('LW', 'ATT', 0.8, 0.18),
    slot('ST', 'ATT', 0.86, 0.5),
    slot('RW', 'ATT', 0.8, 0.82),
  ],
  '3-4-2-1': [
    GOALKEEPER,
    ...BACK_THREE,
    slot('LWB', 'MID', 0.46, 0.12),
    slot('LCM', 'MID', 0.44, 0.38),
    slot('RCM', 'MID', 0.44, 0.62),
    slot('RWB', 'MID', 0.46, 0.88),
    slot('LAM', 'ATT', 0.66, 0.33),
    slot('RAM', 'ATT', 0.66, 0.67),
    slot('ST', 'ATT', 0.86, 0.5),
  ],
  '3-4-1-2': [
    GOALKEEPER,
    ...BACK_THREE,
    slot('LM', 'MID', 0.46, 0.12),
    slot('LCM', 'MID', 0.44, 0.38),
    slot('RCM', 'MID', 0.44, 0.62),
    slot('RM', 'MID', 0.46, 0.88),
    slot('CAM', 'MID', 0.64, 0.5),
    slot('LST', 'ATT', 0.84, 0.4),
    slot('RST', 'ATT', 0.84, 0.6),
  ],
  '5-4-1': [
    GOALKEEPER,
    ...BACK_FIVE,
    slot('LM', 'MID', 0.5, 0.15),
    slot('LCM', 'MID', 0.47, 0.38),
    slot('RCM', 'MID', 0.47, 0.62),
    slot('RM', 'MID', 0.5, 0.85),
    slot('ST', 'ATT', 0.84, 0.5),
  ],
}

/**
 * Fairness score: weighted blend of attendance (reward shows-up) and the
 * inverse of minutesShare (reward those who haven't played much). Higher
 * = stronger candidate to start. Unavailable players score -Infinity so
 * they never bubble up.
 */
/**
 * Move a line-up into another system without losing anyone. The keeper stays
 * in goal; every outfield player goes to the free spot closest to where they
 * stood, nearest pairs first. A coach switching 4-4-2 to 4-2-3-1 keeps their
 * eleven and only adjusts the few that moved, instead of starting over.
 */
export function carryOverLineup(
  fromFormation: string,
  toFormation: string,
  xi: Record<string, string>,
): Record<string, string> {
  const from = FORMATIONS[fromFormation]
  const to = FORMATIONS[toFormation]
  if (!from || !to || fromFormation === toFormation) return { ...xi }

  const next: Record<string, string> = {}
  const placed = from
    .filter((slot) => xi[slot.id])
    .map((slot) => ({ slot, userId: xi[slot.id] }))

  const keeper = placed.find((entry) => entry.slot.position === 'GK')
  const newKeeper = to.find((slot) => slot.position === 'GK')
  if (keeper && newKeeper) next[newKeeper.id] = keeper.userId

  const players = placed.filter((entry) => entry !== keeper)
  const openSlots = to.filter((slot) => slot.position !== 'GK')
  // Depth matters more than side: a defender should stay a defender before
  // staying on the left.
  const distance = (a: FormationSlot, b: FormationSlot) =>
    Math.abs(a.depth - b.depth) * 1.5 + Math.abs(a.lateral - b.lateral)

  const pairs = players.flatMap((player) =>
    openSlots.map((slot) => ({ player, slot, cost: distance(player.slot, slot) })),
  )
  pairs.sort((a, b) => a.cost - b.cost)
  const usedPlayers = new Set<string>()
  const usedSlots = new Set<string>()
  for (const { player, slot } of pairs) {
    if (usedPlayers.has(player.userId) || usedSlots.has(slot.id)) continue
    next[slot.id] = player.userId
    usedPlayers.add(player.userId)
    usedSlots.add(slot.id)
  }
  return next
}

export function fairnessScore(p: SquadPlayer): number {
  if (p.unavailable) return -Infinity
  // 60% attendance weight, 40% rotation-fairness weight. The rotation
  // term inverts minutesShare so a player at 0% plays > a player at 100%.
  return 0.6 * p.attendance + 0.4 * (1 - p.minutesShare)
}

/**
 * Given a formation and a roster, return a starting XI assignment plus
 * the player who got the biggest fairness "rotation in" boost compared
 * to the naive top-attendance picker. The caller can surface this as
 * the "Suggested change: Rotate in X (32% mins)" banner.
 */
export function suggestLineup(
  formation: keyof typeof FORMATIONS | string,
  squad: SquadPlayer[],
):
  | {
      xi: Record<string, string>
      bench: string[]
      rotationHint: SquadPlayer | null
    }
  | null {
  const slots = FORMATIONS[formation]
  if (!slots) return null

  const available = squad.filter((p) => !p.unavailable)
  if (available.length === 0) {
    return { xi: {}, bench: [], rotationHint: null }
  }

  // Sort the bench (by-position) by fairness so we pick best-fit first.
  const byPos = (pos: SquadPlayer['position']) =>
    available
      .filter((p) => p.position === pos)
      .sort((a, b) => fairnessScore(b) - fairnessScore(a))
  const byAttendance = (pos: SquadPlayer['position']) =>
    available
      .filter((p) => p.position === pos)
      .sort((a, b) => b.attendance - a.attendance)

  const used = new Set<string>()
  const xi: Record<string, string> = {}

  // Fill GK first (typically only one preferred GK on amateur squads).
  for (const slot of slots) {
    const pool = byPos(slot.position)
    let pick = pool.find((p) => !used.has(p.userId))
    // If no positional candidates left, fall back to any free player.
    if (!pick) {
      pick = available
        .slice()
        .sort((a, b) => fairnessScore(b) - fairnessScore(a))
        .find((p) => !used.has(p.userId))
    }
    if (pick) {
      xi[slot.id] = pick.userId
      used.add(pick.userId)
    }
  }

  // Compute the player who got the biggest fairness boost — i.e. the
  // player who'd start under the fairness algorithm but NOT under the
  // pure-attendance one. That's the "rotation hint" we surface.
  const fairnessXIIds = new Set(Object.values(xi))
  const naiveUsed = new Set<string>()
  const naiveXI = new Set<string>()
  for (const slot of slots) {
    const pick = byAttendance(slot.position).find((p) => !naiveUsed.has(p.userId))
    if (pick) {
      naiveXI.add(pick.userId)
      naiveUsed.add(pick.userId)
    }
  }
  const rotatedIn = available
    .filter((p) => fairnessXIIds.has(p.userId) && !naiveXI.has(p.userId))
    .sort((a, b) => a.minutesShare - b.minutesShare)
  const rotationHint = rotatedIn[0] ?? null

  const bench = available
    .filter((p) => !used.has(p.userId))
    .sort((a, b) => fairnessScore(b) - fairnessScore(a))
    .slice(0, 7)
    .map((p) => p.userId)

  return { xi, bench, rotationHint }
}
