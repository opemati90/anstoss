import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { MATCH_REPORT_MAX_PER_PLAYER, type MatchReport, type MatchReportPlayer } from '@anstoss/shared'
import { api } from '../../api/client'
import { useClubColors } from '../../context/ClubThemeContext'
import { BottomSheet, Button, Icon, SectionGroup, Text } from '../ui'
import { Haptics } from '../../utils/haptics'
import { RADIUS_FULL, SPACING_LG, SPACING_MD, SPACING_SM, SPACING_XS } from '../../theme/tokens'

type Props = { clubId: string; eventId: string; locale: string }

/**
 * After the match, on the match screen: your own goals and assists, the Man
 * of the Match vote, and the scorers. Players report for two days after the
 * final whistle; a coach can correct anyone at any time.
 */
export function MatchReportPanel({ clubId, eventId, locale }: Props) {
  const { t } = useTranslation()
  const c = useClubColors()
  const [report, setReport] = useState<MatchReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [own, setOwn] = useState({ goals: 0, assists: 0 })
  const [savingOwn, setSavingOwn] = useState(false)
  const [savedOwn, setSavedOwn] = useState(false)
  const [voting, setVoting] = useState<string | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Coach scoresheet: what the coach has tapped, ahead of the server.
  const [drafts, setDrafts] = useState<Record<string, { goals: number; assists: number }>>({})
  // One save in flight per player; taps during it are folded into the next.
  const pending = useRef<Record<string, { goals: number; assists: number } | null>>({})
  const inFlight = useRef<Record<string, boolean>>({})
  const [attempt, setAttempt] = useState(0)
  const base = `/clubs/${clubId}/events/${eventId}/match-report`

  const apply = useCallback((next: MatchReport) => {
    setReport(next)
    const mine = next.players.find((p) => p.userId === next.myUserId)
    if (mine) setOwn({ goals: mine.goals, assists: mine.assists })
  }, [])

  /**
   * Take one player's row from a save response and keep everyone else as is,
   * so a reply built before another player's save cannot revert that player.
   */
  const mergePlayer = useCallback((next: MatchReport, userId: string) => {
    const row = next.players.find((p) => p.userId === userId)
    if (!row) return
    setReport((prev) =>
      prev ? { ...prev, players: prev.players.map((p) => (p.userId === userId ? row : p)) } : next,
    )
  }, [])

  /** After a failed save, show what the server actually holds. */
  const reload = useCallback(() => {
    api<MatchReport>(base)
      .then(apply)
      .catch(() => undefined)
  }, [base, apply])

  useEffect(() => {
    let alive = true
    setFailed(false)
    api<MatchReport>(base)
      .then((next) => alive && apply(next))
      .catch(() => alive && setFailed(true))
    return () => {
      alive = false
    }
  }, [base, apply, attempt])

  if (failed) {
    return (
      <View style={styles.root} testID="match-report-failed">
        <Text variant="label" accessibilityRole="header" color="secondary">
          {t('matchReport.title')}
        </Text>
        <Text variant="footnote" color="secondary">
          {t('matchReport.loadFailed')}
        </Text>
        <Button
          label={t('onboardingFlow.common.retry')}
          variant="bordered"
          onPress={() => setAttempt((n) => n + 1)}
        />
      </View>
    )
  }
  if (!report) return null

  const mine = report.players.find((p) => p.userId === report.myUserId)
  const ownChanged = mine ? mine.goals !== own.goals || mine.assists !== own.assists : false
  const scorers = report.players
    .filter((p) => p.goals > 0 || p.assists > 0)
    .sort((a, b) => b.goals - a.goals || b.assists - a.assists)
  const candidates = report.players.filter((p) => p.userId !== report.myUserId)
  const topVotes = Math.max(0, ...report.players.map((p) => p.motmVotes))
  const winners = topVotes > 0 ? report.players.filter((p) => p.motmVotes === topVotes) : []
  const closes = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(report.closesAt))
  const beforeFullTime = Date.now() < new Date(report.opensAt).getTime()

  const saveOwn = async () => {
    setSavingOwn(true)
    try {
      apply(await api<MatchReport>(`${base}/me`, { method: 'PUT', body: own }))
      Haptics.success()
      setSavedOwn(true)
      setError(null)
    } catch {
      setSavedOwn(false)
      setError(t('matchReport.saveFailed'))
    } finally {
      setSavingOwn(false)
    }
  }

  const vote = async (playerUserId: string) => {
    if (!report.canVote || voting) return
    Haptics.select()
    setVoting(playerUserId)
    try {
      apply(await api<MatchReport>(`${base}/motm`, { method: 'POST', body: { playerUserId } }))
      setError(null)
    } catch {
      setError(t('matchReport.voteFailed'))
    } finally {
      setVoting(null)
    }
  }

  const draftFor = (player: MatchReportPlayer) =>
    drafts[player.userId] ?? { goals: player.goals, assists: player.assists }

  /**
   * Coach scoresheet: update the number on screen at once, and send saves for
   * a player one at a time with the latest numbers, so quick taps are never
   * lost or overwritten by an older reply.
   */
  const changeFor = (player: MatchReportPlayer, next: { goals: number; assists: number }) => {
    setDrafts((prev) => ({ ...prev, [player.userId]: next }))
    pending.current[player.userId] = next
    if (!inFlight.current[player.userId]) void flushFor(player.userId)
  }

  const flushFor = async (userId: string) => {
    inFlight.current[userId] = true
    try {
      while (pending.current[userId]) {
        const body = pending.current[userId]!
        pending.current[userId] = null
        const next = await api<MatchReport>(`${base}/players/${userId}`, { method: 'PUT', body })
        // Only adopt the server's view once nothing newer is waiting.
        if (!pending.current[userId]) {
          mergePlayer(next, userId)
          setDrafts((prev) => {
            const rest = { ...prev }
            delete rest[userId]
            return rest
          })
        }
      }
      setError(null)
    } catch {
      pending.current[userId] = null
      setDrafts((prev) => {
        const rest = { ...prev }
        delete rest[userId]
        return rest
      })
      setError(t('matchReport.saveFailed'))
      reload()
    } finally {
      inFlight.current[userId] = false
    }
  }

  return (
    <View style={styles.root} testID="match-report">
      <Text variant="label" accessibilityRole="header" color="secondary">
        {t('matchReport.title')}
      </Text>

      {report.canReportOwn ? (
        <SectionGroup>
          <View style={styles.ownBlock}>
            <Stepper
              label={t('matchReport.goals')}
              value={own.goals}
              onChange={(goals) => {
                setSavedOwn(false)
                setOwn((prev) => ({ ...prev, goals }))
              }}
              testID="match-report-goals"
            />
            <Stepper
              label={t('matchReport.assists')}
              value={own.assists}
              onChange={(assists) => {
                setSavedOwn(false)
                setOwn((prev) => ({ ...prev, assists }))
              }}
              testID="match-report-assists"
            />
            {ownChanged ? (
              <Button
                label={t('matchReport.save')}
                variant="filled"
                fullWidth
                loading={savingOwn}
                onPress={() => void saveOwn()}
                testID="match-report-save"
              />
            ) : (
              <Text variant="footnote" color="secondary">
                {savedOwn ? t('matchReport.saved') : t('matchReport.openUntil', { when: closes })}
              </Text>
            )}
          </View>
        </SectionGroup>
      ) : report.myUserId && beforeFullTime ? (
        <Text variant="footnote" color="secondary">
          {t('matchReport.opensAfter')}
        </Text>
      ) : report.myUserId && !report.isOpen ? (
        <Text variant="footnote" color="secondary">
          {t('matchReport.closedForYou')}
        </Text>
      ) : null}

      {error ? (
        <Text variant="footnote" color="error" accessibilityLiveRegion="polite" testID="match-report-error">
          {error}
        </Text>
      ) : null}

      {report.canVote || report.totalVotes > 0 ? (
        <View style={styles.block}>
          <Text variant="headline">{t('matchReport.motmTitle')}</Text>
          {report.canVote ? (
            <Text variant="footnote" color="secondary">
              {report.myVote ? t('matchReport.motmChange') : t('matchReport.motmAsk')}
            </Text>
          ) : winners.length > 0 ? (
            <Text variant="callout" weight="semibold">
              {winners.map((w) => w.name).join(', ')}
            </Text>
          ) : null}
          {report.canVote ? (
            <SectionGroup>
              {candidates.map((player) => {
                const chosen = report.myVote === player.userId
                return (
                  <Pressable
                    key={player.userId}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: chosen, busy: voting === player.userId }}
                    accessibilityLabel={t('matchReport.motmVoteFor', { name: player.name })}
                    onPress={() => void vote(player.userId)}
                    style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                    testID={`match-report-vote-${player.userId}`}
                  >
                    <Text variant="callout" weight={chosen ? 'bold' : 'regular'} style={styles.rowName} numberOfLines={1}>
                      {player.name}
                    </Text>
                    {player.motmVotes > 0 ? (
                      <Text variant="footnote" color="secondary" tabular>
                        {player.motmVotes}
                      </Text>
                    ) : null}
                    <Icon
                      name={chosen ? 'checkmark.circle.fill' : 'circle'}
                      size={22}
                      color={chosen ? c.primary : c.borderStrong}
                    />
                  </Pressable>
                )
              })}
            </SectionGroup>
          ) : null}
        </View>
      ) : null}

      {scorers.length > 0 ? (
        <View style={styles.block}>
          <Text variant="headline">{t('matchReport.scorersTitle')}</Text>
          <SectionGroup>
            {scorers.map((player) => (
              <View key={player.userId} style={styles.row}>
                <Text variant="callout" style={styles.rowName} numberOfLines={1}>
                  {player.name}
                </Text>
                <Text variant="footnote" color="secondary" tabular>
                  {[
                    player.goals > 0 ? t('matchReport.goalsCount', { count: player.goals }) : null,
                    player.assists > 0 ? t('matchReport.assistsCount', { count: player.assists }) : null,
                  ]
                    .filter(Boolean)
                    .join('  ')}
                </Text>
              </View>
            ))}
          </SectionGroup>
        </View>
      ) : null}

      {report.canEditAll ? (
        <Button
          label={t('matchReport.editAll')}
          variant="bordered"
          fullWidth
          onPress={() => setEditOpen(true)}
          testID="match-report-edit-all"
        />
      ) : null}

      <BottomSheet visible={editOpen} onClose={() => setEditOpen(false)}>
        <View style={styles.sheet}>
          <Text variant="title3" weight="bold">
            {t('matchReport.editAll')}
          </Text>
          <Text variant="footnote" color="secondary">
            {t('matchReport.editAllHint')}
          </Text>
          {error ? (
            <Text variant="footnote" color="error" accessibilityLiveRegion="polite">
              {error}
            </Text>
          ) : null}
          {/* A scoresheet: the two column headings once, then one line per player. */}
          <View style={styles.sheetHead}>
            <Text variant="caption1" color="secondary" style={styles.sheetHeadName}>
              {t('matchReport.player')}
            </Text>
            <Text variant="caption1" color="secondary" style={styles.sheetHeadColumn}>
              {t('matchReport.goals')}
            </Text>
            <Text variant="caption1" color="secondary" style={styles.sheetHeadColumn}>
              {t('matchReport.assists')}
            </Text>
          </View>
          <ScrollView style={styles.sheetList} showsVerticalScrollIndicator={false}>
            <SectionGroup>
              {report.players.map((player) => (
                <View key={player.userId} style={styles.editRow}>
                  <View style={styles.editName}>
                    {player.jerseyNumber != null ? (
                      <Text variant="data" color="secondary" style={styles.editNumber}>
                        {player.jerseyNumber}
                      </Text>
                    ) : null}
                    <Text
                      variant="subheadline"
                      weight="semibold"
                      numberOfLines={1}
                      style={styles.rowName}
                      accessibilityLabel={player.name}
                    >
                      {shortName(player.name)}
                    </Text>
                  </View>
                  <Stepper
                    bare
                    label={`${player.name}, ${t('matchReport.goals')}`}
                    value={draftFor(player).goals}
                    onChange={(goals) => changeFor(player, { ...draftFor(player), goals })}
                  />
                  <Stepper
                    bare
                    label={`${player.name}, ${t('matchReport.assists')}`}
                    value={draftFor(player).assists}
                    onChange={(assists) => changeFor(player, { ...draftFor(player), assists })}
                  />
                </View>
              ))}
            </SectionGroup>
          </ScrollView>
          <Button label={t('common.done', { defaultValue: 'Done' })} variant="filled" fullWidth onPress={() => setEditOpen(false)} />
        </View>
      </BottomSheet>
    </View>
  )
}

function Stepper({
  label,
  value,
  onChange,
  bare = false,
  testID,
}: {
  label: string
  value: number
  onChange: (next: number) => void
  /** Controls only, for the scoresheet where the column heading names it. */
  bare?: boolean
  testID?: string
}) {
  const { t } = useTranslation()
  const c = useClubColors()
  const button = (delta: number, icon: string, a11y: string) => {
    const next = Math.max(0, Math.min(MATCH_REPORT_MAX_PER_PLAYER, value + delta))
    const disabled = next === value
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={a11y}
        accessibilityState={{ disabled }}
        disabled={disabled}
        hitSlop={bare ? 8 : 6}
        onPress={() => {
          Haptics.select()
          onChange(next)
        }}
        style={({ pressed }) => [
          bare ? styles.stepButtonBare : styles.stepButton,
          bare ? { backgroundColor: c.surfaceSunken } : { borderColor: c.borderStrong },
          disabled && styles.disabled,
          pressed && styles.pressed,
        ]}
        testID={testID ? `${testID}-${delta > 0 ? 'plus' : 'minus'}` : undefined}
      >
        <Icon name={icon} size={bare ? 14 : 16} color={c.textPrimary} />
      </Pressable>
    )
  }
  return (
    <View style={bare ? styles.stepperBare : styles.stepper} accessible={false}>
      {bare ? null : (
        <Text variant="callout" style={styles.stepLabel} numberOfLines={1}>
          {label}
        </Text>
      )}
      {button(-1, 'minus', t('matchReport.less', { label }))}
      <Text
        variant="data"
        style={bare ? styles.stepValueBare : styles.stepValue}
        maxFontSizeMultiplier={bare ? 1.3 : 1.6}
        accessibilityLabel={`${label}: ${value}`}
        testID={testID}
      >
        {value}
      </Text>
      {button(1, 'plus', t('matchReport.more', { label }))}
    </View>
  )
}

/** "David Köhler" → "D. Köhler", so the scoresheet keeps a readable name. */
function shortName(name: string): string {
  const parts = name.trim().split(/\s+/)
  if (parts.length < 2) return name.trim()
  return `${parts[0][0]}. ${parts.slice(1).join(' ')}`
}

/** −, the number and + in one scoresheet column. */
const STEPPER_BARE_WIDTH = 80

const styles = StyleSheet.create({
  root: { gap: SPACING_MD },
  block: { gap: SPACING_SM },
  ownBlock: { padding: SPACING_LG, gap: SPACING_MD },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING_SM,
    minHeight: 48,
    paddingHorizontal: SPACING_LG,
  },
  rowName: { flex: 1 },
  pressed: { opacity: 0.6 },
  disabled: { opacity: 0.35 },
  sheet: { padding: SPACING_LG, gap: SPACING_MD },
  sheetHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING_MD, gap: SPACING_SM },
  sheetHeadName: { flex: 1 },
  sheetHeadColumn: { width: STEPPER_BARE_WIDTH, textAlign: 'center' },
  sheetList: { maxHeight: 460 },
  editRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: SPACING_MD,
    gap: SPACING_SM,
  },
  editName: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: SPACING_XS },
  editNumber: { minWidth: 18, fontSize: 14, lineHeight: 18 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: SPACING_SM },
  stepperBare: {
    width: STEPPER_BARE_WIDTH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  stepLabel: { flex: 1 },
  stepValue: { minWidth: 28, textAlign: 'center', fontSize: 22, lineHeight: 26 },
  stepValueBare: { minWidth: 24, textAlign: 'center', fontSize: 18, lineHeight: 22 },
  stepButtonBare: {
    width: 26,
    height: 26,
    borderRadius: RADIUS_FULL,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepButton: {
    width: 36,
    height: 36,
    borderRadius: RADIUS_FULL,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
