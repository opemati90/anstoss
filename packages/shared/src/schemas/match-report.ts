import { z } from 'zod'

/**
 * After the match: each player's goals and assists, and the Man of the Match
 * vote, on a MATCH event. Players report their own numbers and vote while the
 * window is open (from kick-off until two days after the final whistle);
 * coaches and club admins can correct any player's numbers at any time.
 */

/** Hours after the final whistle that players can still report and vote. */
export const MATCH_REPORT_WINDOW_HOURS = 48
/** Match length assumed when the event has no duration. */
export const MATCH_REPORT_DEFAULT_DURATION_MIN = 105
/** Upper bound per player per match; anything above is a typo. */
export const MATCH_REPORT_MAX_PER_PLAYER = 20

export const matchStatInputSchema = z.object({
  goals: z.number().int().min(0).max(MATCH_REPORT_MAX_PER_PLAYER),
  assists: z.number().int().min(0).max(MATCH_REPORT_MAX_PER_PLAYER),
})
export type MatchStatInput = z.infer<typeof matchStatInputSchema>

export const motmVoteInputSchema = z.object({
  playerUserId: z.string().trim().min(1).max(64),
})
export type MotmVoteInput = z.infer<typeof motmVoteInputSchema>

export type MatchReportPlayer = {
  userId: string
  name: string
  jerseyNumber: number | null
  goals: number
  assists: number
  motmVotes: number
}

export type MatchReport = {
  eventId: string
  /** Kick-off: the report opens. */
  opensAt: string
  /** Two days after the final whistle: player entry and voting close. */
  closesAt: string
  /** Between opensAt and closesAt. */
  isOpen: boolean
  /** The caller is a player on the team and the window is open. */
  canReportOwn: boolean
  /** Coach or club admin: may correct anyone, at any time after kick-off. */
  canEditAll: boolean
  /** The caller is on the team and the window is open. */
  canVote: boolean
  /** The caller's own user id when they are a player on the team. */
  myUserId: string | null
  /** Who the caller voted for, if anyone. */
  myVote: string | null
  totalVotes: number
  /** Every player on the team, with their numbers and votes. */
  players: MatchReportPlayer[]
}
