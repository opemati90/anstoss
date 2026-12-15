import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Localization from 'expo-localization'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import {
  APP_LANGUAGE_STORAGE_KEY,
  DEFAULT_LANGUAGE,
  LEGACY_APP_LANGUAGE_STORAGE_KEY,
  normalizeLanguage,
  parseStoredLanguagePreference,
  resolveDeviceLanguage,
  resolveInitialLanguage,
  serializeLanguagePreference,
  type AppLanguage,
} from './preferences'
import de from './de'
import en from './en'
import fr from './fr'
import it from './it'
import pt from './pt'
import tr from './tr'
import { supportCopy } from './support'

export {
  APP_LANGUAGES,
  APP_LANGUAGE_STORAGE_KEY,
  DEFAULT_LANGUAGE,
  normalizeLanguage,
  resolveInitialLanguage,
  serializeLanguagePreference,
  type AppLanguage,
} from './preferences'

void i18n.use(initReactI18next).init({
  resources: {
    de: { translation: { ...de, support: supportCopy.de } },
    en: { translation: { ...en, support: supportCopy.en } },
    fr: { translation: { ...fr, support: supportCopy.fr } },
    pt: { translation: { ...pt, support: supportCopy.pt } },
    it: { translation: { ...it, support: supportCopy.it } },
    tr: { translation: { ...tr, support: supportCopy.tr } },
  },
  lng: DEFAULT_LANGUAGE,
  fallbackLng: DEFAULT_LANGUAGE,
  interpolation: {
    escapeValue: false,
  },
})

let initializationPromise: Promise<void> | null = null

export async function initializeI18n() {
  if (initializationPromise) {
    return initializationPromise
  }

  initializationPromise = (async () => {
    // Locale resolution: stored user preference wins; otherwise pick the
    // first supported language from the device's preference list; English
    // as the final fallback for unsupported locales.
    // Drop the pre-v2 choice once (see preferences.ts).
    await AsyncStorage.removeItem(LEGACY_APP_LANGUAGE_STORAGE_KEY).catch(() => undefined)
    const stored = await AsyncStorage.getItem(APP_LANGUAGE_STORAGE_KEY).catch(() => null)
    const initialLanguage = resolveInitialLanguage(stored, deviceLocaleTags())

    if (i18n.resolvedLanguage !== initialLanguage) {
      await i18n.changeLanguage(initialLanguage)
    }
  })()

  return initializationPromise
}

function deviceLocaleTags(): string[] {
  try {
    return Localization.getLocales().map((l) => l.languageTag ?? l.languageCode ?? '')
  } catch {
    return []
  }
}

/** The phone's language, when we ship it; else the default. */
export function getDeviceLanguage(): AppLanguage {
  return resolveDeviceLanguage(deviceLocaleTags()) ?? DEFAULT_LANGUAGE
}

/** True while the app follows the phone (nobody picked a language in the app). */
export async function isFollowingPhoneLanguage(): Promise<boolean> {
  const stored = await AsyncStorage.getItem(APP_LANGUAGE_STORAGE_KEY).catch(() => null)
  return parseStoredLanguagePreference(stored) === null
}

/**
 * Pick a language for the app, or 'phone' to follow the phone's language
 * again. Either way the account follows, so pushes and emails match.
 */
export async function setAppLanguage(language: AppLanguage | 'phone') {
  let nextLanguage: AppLanguage
  if (language === 'phone') {
    await AsyncStorage.removeItem(APP_LANGUAGE_STORAGE_KEY)
    nextLanguage = getDeviceLanguage()
  } else {
    nextLanguage = normalizeLanguage(language)
    await AsyncStorage.setItem(APP_LANGUAGE_STORAGE_KEY, serializeLanguagePreference(nextLanguage))
  }
  await i18n.changeLanguage(nextLanguage)
  // Persist to server so chat translation targets the user's choice on
  // every device — but only when it differs from what the server already has
  // (R9: this used to PATCH /me on every launch, e.g. from the e2e bootstrap
  // and before sign-in, where the request could only 401).
  void syncPreferredLanguage().catch(() => undefined)
}

// ── Server language sync (R9) ──────────────────────────────────────────────
// `undefined` = /me not loaded yet (signed out or still loading): never PATCH.
// `null` = the server has no preference stored.
let serverLanguage: string | null | undefined
let syncInFlight: Promise<void> | null = null
// Bumped on every sign-in/sign-out so a save finishing late cannot write the
// previous account's language into the next session.
let serverSession = 0

/**
 * Called by AuthContext after every /me load (and with `undefined` on sign-out).
 * The phone decides: the account takes the app's language (a choice made on
 * this phone, else the phone's own language), never the other way round, so a
 * German phone never turns English because of what an account had stored.
 */
export function noteServerLanguage(value: string | null | undefined) {
  if (value === undefined || serverLanguage === undefined) serverSession += 1
  serverLanguage = value === undefined ? undefined : value ? normalizeLanguage(value) : null
  if (serverLanguage === undefined) return
  void reconcileWithServer().catch(() => undefined)
}

async function reconcileWithServer() {
  // Wait for start-up resolution so the account gets the real app language.
  if (initializationPromise) await initializationPromise.catch(() => undefined)
  await syncPreferredLanguage()
}

/** PATCH /me only when signed in and the choice differs from the server. */
export async function syncPreferredLanguage(): Promise<void> {
  if (serverLanguage === undefined) return
  if (syncInFlight) {
    // A newer choice made while a save runs is sent right after it.
    await syncInFlight.catch(() => undefined)
    return syncPreferredLanguage()
  }
  const current = getAppLanguage()
  if (serverLanguage === current) return
  const session = serverSession
  syncInFlight = (async () => {
    try {
      await persistPreferredLanguage(current)
      if (session === serverSession) serverLanguage = current
    } finally {
      syncInFlight = null
    }
  })()
  return syncInFlight
}

/**
 * The phone's language can change while the app sits in the background. When
 * the app follows the phone, pick the new language up on return.
 */
export async function followPhoneLanguageIfNeeded(): Promise<void> {
  if (!(await isFollowingPhoneLanguage())) return
  const phone = getDeviceLanguage()
  if (getAppLanguage() === phone) return
  await i18n.changeLanguage(phone)
  void syncPreferredLanguage().catch(() => undefined)
}

/** Test hook: forget the server language between specs. */
export function __resetLanguageSyncForTests() {
  serverLanguage = undefined
  syncInFlight = null
  serverSession = 0
}

/**
 * Lazy-required to avoid a circular dep between api/client and i18n —
 * api/client imports i18n synchronously, so requiring it eagerly here would
 * deadlock module init. Using `require` (CommonJS) sidesteps the dynamic
 * `import()` ESM flag check.
 */
async function persistPreferredLanguage(language: AppLanguage): Promise<void> {
  const { api } = require('../api/client') as typeof import('../api/client')
  await api('/me', { method: 'PATCH', body: { preferredLanguage: language } })
}

export function getAppLanguage(): AppLanguage {
  return normalizeLanguage(i18n.resolvedLanguage || i18n.language)
}

export function getAppLocale(language: AppLanguage) {
  switch (language) {
    case 'de':
      return 'de-DE'
    case 'fr':
      return 'fr-FR'
    case 'pt':
      return 'pt-PT'
    case 'it':
      return 'it-IT'
    case 'tr':
      return 'tr-TR'
    default:
      return 'en-GB'
  }
}

export function getLanguageLabel(language: AppLanguage) {
  switch (language) {
    case 'de':
      return 'Deutsch'
    case 'fr':
      return 'Français'
    case 'pt':
      return 'Português'
    case 'it':
      return 'Italiano'
    case 'tr':
      return 'Türkçe'
    default:
      return 'English'
  }
}

export default i18n
