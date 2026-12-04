import { FORMATIONS, suggestLineup, type SquadPlayer } from '../lineupFairness'
import { FORMATIONS as CARD_FORMATIONS, slotsByLine } from '../../components/chat/lineupFormations'

const REQUESTED = [
  '4-2-3-1', '4-4-2', '4-3-3', '3-5-2', '4-1-4-1', '4-4-1-1', '4-1-2-1-2', '4-2-2-2',
  '4-5-1', '4-3-2-1', '3-4-3', '3-4-2-1', '3-4-1-2', '5-3-2', '5-4-1', '4-6-0',
]

describe('formations', () => {
  it.each(REQUESTED)('%s fields eleven players with one keeper and no repeated spot', (key) => {
    const slots = FORMATIONS[key]
    expect(slots).toBeDefined()
    expect(slots).toHaveLength(11)
    expect(slots.filter((slot) => slot.position === 'GK')).toHaveLength(1)
    expect(new Set(slots.map((slot) => slot.id)).size).toBe(11)
  })

  it.each(REQUESTED)('%s keeps every spot on the pitch', (key) => {
    for (const slot of FORMATIONS[key]) {
      expect(slot.depth).toBeGreaterThan(0)
      expect(slot.depth).toBeLessThan(1)
      expect(slot.lateral).toBeGreaterThan(0)
      expect(slot.lateral).toBeLessThan(1)
    }
  })

  it.each(REQUESTED)('%s draws as a line-up card in chat', (key) => {
    const positions = CARD_FORMATIONS[key]
    expect(positions).toHaveLength(11)
    expect(slotsByLine(key, positions)).not.toBeNull()
  })

  it('fills every spot of a new system from a full squad', () => {
    const squad: SquadPlayer[] = Array.from({ length: 16 }, (_, index) => ({
      userId: `p${index}`,
      name: `Player ${index}`,
      jerseyNumber: index + 1,
      position: index === 0 ? 'GK' : index < 6 ? 'DEF' : index < 11 ? 'MID' : 'ATT',
      attendance: 0.8,
      minutesShare: 0.5,
      unavailable: false,
    }))
    const result = suggestLineup('3-4-2-1', squad)
    expect(Object.keys(result?.xi ?? {})).toHaveLength(11)
  })
})
