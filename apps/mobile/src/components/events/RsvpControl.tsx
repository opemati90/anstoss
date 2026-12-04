import { memo, useCallback, useState } from 'react'
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { useTranslation } from 'react-i18next'
import Animated, { FadeIn, LinearTransition } from 'react-native-reanimated'
import { Icon, Text } from '../ui'
import { useClubColors } from '../../context/ClubThemeContext'
import type { ClubTheme } from '../../theme/club-theme'
import { Radius, RADIUS_FULL, RADIUS_MD, SPACING_SM, SPACING_XS } from '../../theme/tokens'
import { Haptics } from '../../utils/haptics'
import { UnavailableReasonSheet, type AbsenceDetail } from './UnavailableReasonSheet'

export type RsvpStatus = 'YES' | 'MAYBE' | 'NO'
export type { AbsenceDetail }

/**
 * Answer colours, one accent (DESIGN.md, 2026-09-11): a reply is a choice,
 * not three alert states. Zusage carries the club colour, Vielleicht and
 * Absage stay neutral; the icon and label carry the meaning. Kept as a
 * helper because home marks a given answer with it.
 */
export function rsvpTone(status: RsvpStatus, c: ClubTheme): { fg: string; bg: string } {
  if (status === 'YES') return { fg: c.primary, bg: c.primary50 }
  if (status === 'MAYBE') return { fg: c.textPrimary, bg: c.surfaceMuted }
  return { fg: c.textSecondary, bg: c.surfaceSunken }
}

const OPTIONS: Array<{ status: RsvpStatus; icon: string; labelKey: string }> = [
  { status: 'YES', icon: 'checkmark', labelKey: 'eventFlow.rsvp.yes' },
  { status: 'MAYBE', icon: 'questionmark', labelKey: 'eventFlow.rsvp.maybe' },
  { status: 'NO', icon: 'xmark', labelKey: 'eventFlow.rsvp.no' },
]

export type RsvpControlProps = {
  value: RsvpStatus | null
  /**
   * Called with the answer. An Absage arrives only after the reason sheet is
   * confirmed, with the optional reason and note.
   */
  onChange: (status: RsvpStatus, absence?: AbsenceDetail) => void
  disabled?: boolean
  /**
   * `default` is the segmented answer of the event screen; `compact` is the
   * row of three round buttons under a schedule row (36pt visual, 44pt touch
   * target).
   */
  size?: 'default' | 'compact'
  /** Skip the Absage sheet (e.g. a coach correcting a reply). Default: ask. */
  askReason?: boolean
  /** Name shown in the sheet when a parent answers for a child. */
  subjectName?: string | null
  /**
   * Screen-reader name of the radio group, e.g. "Training, Di 29.09.". Needed
   * wherever several controls sit in one list, so each answer is announced
   * with the event it belongs to.
   */
  accessibilityLabel?: string
  /** "So · Heimspiel gegen X": names the event in the Absage sheet. */
  contextLabel?: string | null
  style?: StyleProp<ViewStyle>
  testID?: string
}

/**
 * The app's single availability control: a tick, a question mark and a cross.
 *
 * Three symbols instead of three words: they read at a glance and need no
 * translation. Once an answer is chosen it spells itself out ("✓ Going") so
 * the reply can be read back, while the other two stay symbols. The words are
 * also each answer's screen-reader name. One accent (DESIGN.md): the chosen
 * answer is filled with the club colour, the others stay neutral. Absage opens
 * the short reason sheet everywhere this control is used, so the coach gets
 * the same information no matter where the player answered.
 */
export const RsvpControl = memo(function RsvpControl({
  value,
  onChange,
  disabled = false,
  size = 'default',
  askReason = true,
  subjectName,
  accessibilityLabel,
  contextLabel,
  style,
  testID,
}: RsvpControlProps) {
  const c = useClubColors()
  const { t } = useTranslation()
  const compact = size === 'compact'
  const [sheetOpen, setSheetOpen] = useState(false)

  const handlePress = useCallback(
    (status: RsvpStatus) => {
      if (disabled) return
      Haptics.select()
      if (status === 'NO' && askReason) {
        setSheetOpen(true)
        return
      }
      onChange(status)
    },
    [askReason, disabled, onChange],
  )

  const handleAbsence = useCallback(
    (detail: AbsenceDetail) => {
      setSheetOpen(false)
      onChange('NO', detail)
    },
    [onChange],
  )

  return (
    <>
      <View
        testID={testID}
        style={[
          compact ? styles.pills : [styles.track, { backgroundColor: c.surfaceSunken }],
          disabled && styles.disabled,
          style,
        ]}
        accessibilityRole="radiogroup"
        accessibilityLabel={accessibilityLabel}
      >
        {OPTIONS.map((option) => {
          const isActive = value === option.status
          const label = t(option.labelKey)
          const fg = isActive ? c.onPrimary : compact ? c.textPrimary : c.textSecondary
          return (
            <Animated.View
              key={option.status}
              layout={LinearTransition.duration(200)}
              style={
                compact
                  ? undefined
                  : isActive
                    ? styles.segmentWrapActive
                    : styles.segmentWrap
              }
            >
              <Pressable
                testID={testID ? `${testID}-${option.status}` : undefined}
                onPress={() => handlePress(option.status)}
                disabled={disabled}
                hitSlop={compact ? PILL_HIT_SLOP : undefined}
                accessibilityRole="radio"
                accessibilityLabel={subjectName ? `${subjectName}: ${label}` : label}
                accessibilityHint={accessibilityLabel}
                accessibilityState={{ selected: isActive, checked: isActive, disabled }}
                style={({ pressed }) => [
                  compact ? styles.pill : styles.segment,
                  compact && isActive && styles.pillActive,
                  compact
                    ? isActive
                      ? { backgroundColor: c.primary, borderColor: c.primary }
                      : { backgroundColor: 'transparent', borderColor: c.borderStrong }
                    : isActive
                      ? { backgroundColor: c.primary }
                      : null,
                  pressed && !isActive && styles.pressed,
                ]}
              >
                <Icon name={option.icon} size={compact ? COMPACT_ICON : ICON_SIZE} color={fg} />
                {/* The chosen answer spells itself out; the others stay symbols. */}
                {isActive ? (
                  <Animated.View entering={FadeIn.duration(180)} style={styles.labelWrap}>
                    <Text
                      variant={compact ? 'footnote' : 'subheadline'}
                      weight="bold"
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      minimumFontScale={0.8}
                      style={{ color: fg }}
                    >
                      {label}
                    </Text>
                  </Animated.View>
                ) : null}
              </Pressable>
            </Animated.View>
          )
        })}
      </View>
      {askReason ? (
        <UnavailableReasonSheet
          visible={sheetOpen}
          subjectName={subjectName}
          contextLabel={contextLabel}
          onSubmit={handleAbsence}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
    </>
  )
})

const ICON_SIZE = 24
const COMPACT_ICON = 18
/** Segmented track inset (design `.seg`: 4pt). */
const TRACK_PAD = SPACING_XS
/** Compact buttons are 36pt; 4pt slop each side makes the target 44pt. */
const PILL_HIT_SLOP = { top: 4, bottom: 4, left: 4, right: 4 }

const styles = StyleSheet.create({
  track: {
    flexDirection: 'row',
    gap: SPACING_XS,
    padding: TRACK_PAD,
    borderRadius: Radius.lg,
    borderCurve: 'continuous',
  },
  pills: { flexDirection: 'row', gap: SPACING_SM },
  disabled: { opacity: 0.5 },
  pressed: { opacity: 0.7 },
  segmentWrap: { flex: 1 },
  // The chosen answer takes the room its word needs.
  segmentWrapActive: { flex: 2.4 },
  segment: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACING_XS + 2,
    paddingHorizontal: SPACING_SM,
    borderRadius: RADIUS_MD,
    borderCurve: 'continuous',
  },
  labelWrap: { flexShrink: 1 },
  pill: {
    minWidth: 36,
    height: 36,
    flexDirection: 'row',
    gap: SPACING_XS,
    borderRadius: RADIUS_FULL,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillActive: { paddingHorizontal: SPACING_SM + 4 },
})
