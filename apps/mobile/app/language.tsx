import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Button, Icon, IconButton, Text } from '../src/components/ui'
import { useClubColors } from '../src/context/ClubThemeContext'
import { useAuth } from '../src/context/AuthContext'
import { AiTranslationPreference } from '../src/components/AiTranslationPreference'
import i18n, {
  APP_LANGUAGES,
  getAppLanguage,
  getDeviceLanguage,
  isFollowingPhoneLanguage,
  setAppLanguage,
  type AppLanguage,
} from '../src/i18n'
import { useOnboardingHero } from '../src/onboarding/WelcomeHero'
import {
  RADIUS_CARD,
  RADIUS_FULL,
  SCREEN_PADDING,
  SPACING_MD,
  hairline,
  space,
} from '../src/theme/tokens'

/** Autonyms remain recognizable even when the reader chose the wrong language. */
const LANGUAGE_NAMES: Record<AppLanguage, string> = {
  de: 'Deutsch',
  en: 'English',
  fr: 'Français',
  it: 'Italiano',
  pt: 'Português',
  tr: 'Türkçe',
}

/**
 * Sprache (2026-11 redesign): radio rows with the language code, a club-green
 * preview card that already speaks the picked language, and "Übernehmen".
 * The app switches only on apply, so the preview is the safe place to look.
 */
export default function LanguageScreen() {
  const { t } = useTranslation()
  const { user, token } = useAuth()
  const c = useClubColors()
  const { bg: hero, fg: onHero } = useOnboardingHero()
  const insets = useSafeAreaInsets()
  type Choice = AppLanguage | 'phone'
  const deviceLanguage = getDeviceLanguage()
  // Until we know otherwise, assume the app follows the phone.
  const [current, setCurrent] = useState<Choice>('phone')
  const [picked, setPicked] = useState<Choice>('phone')
  const [applying, setApplying] = useState(false)
  // Choices wait until the current setting is known.
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let alive = true
    void isFollowingPhoneLanguage().then((following) => {
      if (!alive) return
      const choice: Choice = following ? 'phone' : getAppLanguage()
      setCurrent(choice)
      setPicked(choice)
      setLoaded(true)
    })
    return () => {
      alive = false
    }
  }, [])

  const effective: AppLanguage = picked === 'phone' ? deviceLanguage : picked
  // The preview and the screen chrome read in the picked language.
  const tp = useMemo(() => i18n.getFixedT(effective), [effective])

  const apply = async () => {
    if (picked === current) {
      router.back()
      return
    }
    setApplying(true)
    try {
      await setAppLanguage(picked)
    } finally {
      setApplying(false)
    }
    router.back()
  }

  return (
    <View style={[styles.root, { backgroundColor: c.background }]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingTop: insets.top + space.md }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.header}>
          <IconButton
            variant="outlined"
            onPress={() => router.back()}
            accessibilityLabel={t('common.back')}
          >
            <Icon name="chevron.left" size={20} color={c.textPrimary} />
          </IconButton>
          <Text variant="title2" accessibilityRole="header" style={styles.title}>
            {tp('more.language', { defaultValue: 'Language' })}
          </Text>
        </View>

        <View
          style={[styles.group, { backgroundColor: c.surface }]}
          accessibilityRole="radiogroup"
          accessibilityLabel={t('more.language', { defaultValue: 'Language' })}
        >
          <Pressable
            onPress={() => setPicked('phone')}
            disabled={!loaded}
            accessibilityRole="radio"
            accessibilityState={{ selected: picked === 'phone' }}
            accessibilityLabel={tp('onboardingFlow.language.phone', { defaultValue: 'Phone language' })}
            android_ripple={{ color: c.borderDefault }}
            style={[styles.row, { borderBottomWidth: hairline, borderBottomColor: c.borderSubtle }]}
            testID="language-phone"
          >
            <Icon name="globe" size={18} color={c.textSecondary} style={styles.code} />
            <View style={styles.rowCopy}>
              <Text variant="body" weight="semibold" style={styles.rowName}>
                {tp('onboardingFlow.language.phone', { defaultValue: 'Phone language' })}
              </Text>
              <Text variant="caption1" color="secondary">
                {LANGUAGE_NAMES[deviceLanguage]}
              </Text>
            </View>
            <View
              style={[
                styles.radio,
                picked === 'phone'
                  ? { borderWidth: 7, borderColor: c.ink }
                  : { borderWidth: 2, borderColor: c.borderControl },
              ]}
            />
          </Pressable>
          {APP_LANGUAGES.map((code, index) => {
            const active = picked === code
            const name = LANGUAGE_NAMES[code]
            return (
              <Pressable
                key={code}
                onPress={() => setPicked(code)}
                disabled={!loaded}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
                accessibilityLabel={`${name} (${tp(`onboardingFlow.language.names.${code}`)})`}
                android_ripple={{ color: c.borderDefault }}
                style={[
                  styles.row,
                  index < APP_LANGUAGES.length - 1 && {
                    borderBottomWidth: hairline,
                    borderBottomColor: c.borderSubtle,
                  },
                ]}
                testID={`language-${code}`}
              >
                <Text variant="data" color="secondary" style={styles.code}>
                  {code.toUpperCase()}
                </Text>
                <View style={styles.rowCopy}>
                  <Text variant="body" weight="semibold" style={styles.rowName}>
                    {name}
                  </Text>
                  <Text variant="caption1" color="secondary">
                    {tp(`onboardingFlow.language.names.${code}`)}
                  </Text>
                </View>
                <View
                  style={[
                    styles.radio,
                    active
                      ? { borderWidth: 7, borderColor: c.ink }
                      : { borderWidth: 2, borderColor: c.borderControl },
                  ]}
                />
              </Pressable>
            )
          })}
        </View>

        <View
          style={[styles.preview, { backgroundColor: hero }]}
        >
          <Text variant="label" color={c.accent}>
            {tp('onboardingFlow.language.preview', { defaultValue: 'Preview' })}
          </Text>
          <Text variant="display" color={onHero} style={styles.previewTitle}>
            {tp('onboardingFlow.welcome.claim', { defaultValue: 'Your club.\nOne kickoff.' })}
          </Text>
          <Text variant="footnote" color={c.onHeroMuted} style={styles.previewBody}>
            {tp('onboardingFlow.language.previewBody', {
              defaultValue:
                'Fixtures, availability, lineups, chat and dues in one place. No more group-chat chaos.',
            })}
          </Text>
          <View style={[styles.previewButton, { backgroundColor: c.accent }]}>
            <Text variant="subheadline" weight="bold" color={c.onAccent}>
              {tp('onboardingFlow.welcome.joinCta')}
            </Text>
          </View>
        </View>

        <Text variant="footnote" color="secondary">
          {tp('onboardingFlow.language.note', {
            defaultValue: 'Also applies to notifications and emails.',
          })}
        </Text>
        {user && token ? <AiTranslationPreference key={`${user.id}:${token}`} language={effective} sessionToken={token} /> : null}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: insets.bottom + space.md }]}>
        <Button
          label={tp('onboardingFlow.language.apply', { defaultValue: 'Apply' })}
          onPress={() => void apply()}
          loading={applying}
          disabled={!loaded}
          size="lg"
          fullWidth
          testID="language-apply"
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: { flex: 1 },
  content: {
    paddingHorizontal: SCREEN_PADDING,
    paddingBottom: space.lg,
    gap: SPACING_MD + 8,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: SPACING_MD },
  title: { flex: 1, minWidth: 0, fontSize: 26, lineHeight: 29 },
  group: {
    borderRadius: RADIUS_CARD,
    borderCurve: 'continuous',
    paddingHorizontal: space.md,
  },
  row: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING_MD + 2,
    paddingVertical: space.sm,
  },
  rowName: { fontSize: 16, lineHeight: 20 },
  previewBody: { lineHeight: 20 },
  code: { width: 30, fontSize: 15, lineHeight: 18 },
  rowCopy: { flex: 1, minWidth: 0, gap: 1 },
  radio: { width: 22, height: 22, borderRadius: RADIUS_FULL },
  preview: {
    borderRadius: RADIUS_CARD,
    borderCurve: 'continuous',
    padding: SPACING_MD + 6,
    gap: SPACING_MD - 2,
  },
  previewTitle: { fontSize: 34, lineHeight: 34 },
  previewButton: {
    minHeight: 44,
    borderRadius: RADIUS_FULL,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footer: { paddingHorizontal: SCREEN_PADDING, paddingTop: space.sm },
})
