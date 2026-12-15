import AsyncStorage from '@react-native-async-storage/async-storage'

const mockApi = jest.fn().mockResolvedValue({})
jest.mock('../../api/client', () => ({ api: (...args: unknown[]) => mockApi(...args) }))

import i18n, {
  __resetLanguageSyncForTests,
  getDeviceLanguage,
  initializeI18n,
  isFollowingPhoneLanguage,
  noteServerLanguage,
  serializeLanguagePreference,
  setAppLanguage,
  APP_LANGUAGE_STORAGE_KEY,
} from '../index'
import { LEGACY_APP_LANGUAGE_STORAGE_KEY } from '../preferences'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

// R9: PATCH /me only when the language really differs from the server's.
describe('language sync with the server', () => {
  beforeEach(async () => {
    mockApi.mockClear()
    __resetLanguageSyncForTests()
    await AsyncStorage.removeItem(APP_LANGUAGE_STORAGE_KEY)
    await i18n.changeLanguage('de')
  })

  it('does not PATCH before /me is known (signed out, e2e bootstrap)', async () => {
    await setAppLanguage('en')
    await flush()
    expect(mockApi).not.toHaveBeenCalled()
  })

  it('does not PATCH when the server already has the same language', async () => {
    await AsyncStorage.setItem(APP_LANGUAGE_STORAGE_KEY, serializeLanguagePreference('de'))
    noteServerLanguage('de')
    await flush()
    await setAppLanguage('de')
    await flush()
    expect(mockApi).not.toHaveBeenCalled()
  })

  it('PATCHes once when the user picks a different language', async () => {
    noteServerLanguage('de')
    await flush()
    await setAppLanguage('fr')
    await flush()
    expect(mockApi).toHaveBeenCalledTimes(1)
    expect(mockApi).toHaveBeenCalledWith('/me', {
      method: 'PATCH',
      body: { preferredLanguage: 'fr' },
    })
  })

  it('keeps the phone language and moves the account to it, never the other way round', async () => {
    // The app follows a German phone; the account was stored as English.
    noteServerLanguage('en')
    await flush()
    await flush()
    expect(i18n.language).toBe('de')
    expect(mockApi).toHaveBeenCalledWith('/me', {
      method: 'PATCH',
      body: { preferredLanguage: 'de' },
    })
  })

  it('goes back to the phone language when the user picks Phone language', async () => {
    await setAppLanguage('en')
    expect(i18n.language).toBe('en')
    await setAppLanguage('phone')
    expect(await isFollowingPhoneLanguage()).toBe(true)
    expect(i18n.language).toBe(getDeviceLanguage())
  })
})

describe('saving the language', () => {
  beforeEach(async () => {
    mockApi.mockClear()
    __resetLanguageSyncForTests()
    await AsyncStorage.removeItem(APP_LANGUAGE_STORAGE_KEY)
    await i18n.changeLanguage('de')
  })

  it('sends a choice made while an earlier save is still running', async () => {
    noteServerLanguage('de')
    await flush()
    let release: () => void = () => undefined
    mockApi.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({}))))
    const first = setAppLanguage('fr')
    await flush()
    const second = setAppLanguage('it')
    await flush()
    release()
    await first
    await second
    await flush()
    await flush()
    const sent = mockApi.mock.calls.map((call) => call[1].body.preferredLanguage)
    expect(sent[sent.length - 1]).toBe('it')
  })
})

describe('start-up language', () => {
  it('drops a choice saved before the v2 key and follows the phone', async () => {
    await AsyncStorage.setItem(LEGACY_APP_LANGUAGE_STORAGE_KEY, serializeLanguagePreference('en'))
    await AsyncStorage.removeItem(APP_LANGUAGE_STORAGE_KEY)
    await initializeI18n()
    expect(await AsyncStorage.getItem(LEGACY_APP_LANGUAGE_STORAGE_KEY)).toBeNull()
    expect(i18n.language).toBe(getDeviceLanguage())
  })
})
