import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const src = new URL('../src/', import.meta.url)
const read = (name) => readFileSync(new URL(name, src), 'utf8')
const attrs = {}
const document = {
  readyState: 'loading',
  body: { dataset: { site: 'home' } },
  head: { querySelector: () => null },
  documentElement: {
    setAttribute: (name, value) => {
      attrs[name] = value
    },
  },
  querySelector: () => null,
  getElementById: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  dispatchEvent: () => {},
}
const window = {
  localStorage: { getItem: () => null, setItem: () => {} },
  location: { href: 'https://anstoss.io/' },
}
// The shipped pages load i18n.js WITHOUT the price catalogue (free launch), so
// it must define the translator on its own, in every language.
{
  const bareWindow = { localStorage: window.localStorage, location: window.location }
  runInNewContext(read('i18n.js'), { window: bareWindow, document, URL, URLSearchParams, CustomEvent: class {} })
  assert.ok(bareWindow.AnstossI18n, 'i18n.js must load without plan-packages.js')
  for (const language of bareWindow.AnstossI18n.langs) {
    bareWindow.AnstossI18n.choose(language)
    assert.ok(bareWindow.AnstossI18n.t().free_for?.length > 0, `${language}: free_for without the price catalogue`)
  }
  for (const page of ['index.html', 'signup.html']) {
    assert.ok(!read(page).includes('plan-packages.js'), `${page} must not load the price catalogue while Anstoss is free`)
  }
  assert.ok(!/href="#pricing"[^>]*data-t="nav_pricing"/.test(read('index.html')), 'No pricing link in the navigation while Anstoss is free')
}
runInNewContext(read('plan-packages.js'), { window })
const { PLAN_PACKAGES } = await import('@anstoss/shared')
assert.equal(JSON.stringify(window.AnstossPlanPackages), JSON.stringify(PLAN_PACKAGES), 'Website prices and limits must match the shared catalogue')
assert.equal(PLAN_PACKAGES.length, 3, 'Exactly three paid packages; Free is separate')
runInNewContext(read('i18n.js'), { window, document, URL, URLSearchParams, CustomEvent: class {} })
const i18n = window.AnstossI18n
const price = (value) => Number(value.replace(/[^\d.,]/g, '').replace(',', '.'))
for (const language of i18n.langs) {
  i18n.choose(language)
  const t = i18n.t()
  assert.equal(t.package_labels.length, 3, `${language}: exactly three package labels`)
  assert.ok(!/7 (teams|Teams)|6 (teams|Teams)/.test(t.pr_note), `${language}: no retired package claim`)
  assert.equal(attrs.lang, language)
  assert.equal(attrs.dir, language === 'ar' ? 'rtl' : 'ltr')
  document.body.dataset.site = 'signup'
  i18n.choose(language)
  assert.equal(document.title, `Anstoss – ${t.signup.title}`)
  document.body.dataset.site = 'home'
  assert.ok(price(t.club_py) < price(t.club_pm) * 12, `${language}: yearly saving`)
  assert.equal(Math.round(price(t.club_py) * 100), PLAN_PACKAGES[0].yearly)
  assert.equal(Math.round(price(t.club_pm) * 100), PLAN_PACKAGES[0].monthly)
  for (const key of [
    'title',
    'body',
    'email',
    'skip',
    'existing',
    'open',
    'download',
    'support',
    'back',
  ]) {
    assert.ok(t.signup[key]?.length > 0, `${language}: signup.${key}`)
  }
  // Verify every declared homepage text key resolves, not just dictionary parity.
  for (const [, key] of read('index.html').matchAll(/data-t="([^"]+)"/g)) {
    assert.equal(
      typeof key.split('.').reduce((v, part) => v?.[part], t),
      'string',
      `${language}: ${key}`,
    )
  }
}
i18n.choose('en')
assert.match(i18n.t().lang_b, /Automatic chat translation is currently unavailable\./)
assert.ok(!i18n.t().club_feats.some((feature) => /translation|stand-in/i.test(feature)))
// Anstoss has nothing to do with fussball.de any more: no mention anywhere.
assert.ok(!/fussball\.de|dfbnet/i.test(JSON.stringify(i18n.t())), 'No fussball.de wording in translations')
for (const page of ['index.html', 'signup.html', 'legal.html', 'account-deletion.html', 'join.html']) {
  assert.ok(!/fussball\.de|dfbnet/i.test(read(page)), `${page} mentions fussball.de`)
}
assert.match(i18n.t().signup.email, /personal email/)
const signup = read('signup.html')
assert.ok(!signup.includes('<form'), 'Signup must not pretend a mailto pilot form registers a club')
assert.ok(signup.includes('anstoss://sign-in?intent=club-setup'))
assert.ok(!signup.includes('24 Stunden'))
for (const page of ['index.html', 'signup.html', 'legal.html', 'account-deletion.html']) {
  for (const [, path] of read(page).matchAll(/(?:src|href)="\.\/([^"?#]+)/g)) {
    assert.ok(existsSync(fileURLToPath(new URL(path, src))), `${page}: missing local asset ${path}`)
  }
}
console.log('Website smoke passed: seven locales, annual saving, signup and local links')
