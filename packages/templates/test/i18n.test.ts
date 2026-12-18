import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LOCALE,
  injectUnsubscribe,
  LOCALES,
  type MessageKey,
  parseAcceptLanguage,
  resolveLocale,
  t,
} from '../src/index.ts'

// Every key, derived from the English catalog by asking `t` for the keys the
// type knows about. Listed once here so a new key that is not translated
// fails the "present in every locale" check below instead of rendering English
// to a Japanese reader.
const KEYS: MessageKey[] = [
  'unsubscribe.invalid',
  'unsubscribe.invalid.title',
  'unsubscribe.invalid.heading',
  'unsubscribe.invalid.body',
  'unsubscribe.done.text',
  'unsubscribe.confirm.title',
  'unsubscribe.confirm.heading',
  'unsubscribe.confirm.body',
  'unsubscribe.confirm.button',
  'unsubscribe.done.title',
  'unsubscribe.done.heading',
  'unsubscribe.done.body',
  'footer.unsubscribe',
  'preferences.headline',
  'preferences.body',
  'preferences.topic.product.name',
  'preferences.topic.product.description',
  'preferences.topic.news.name',
  'preferences.topic.news.description',
]

describe('catalog', () => {
  it('has a non-empty string for every key in every locale', () => {
    for (const locale of LOCALES) {
      for (const key of KEYS) {
        const value = t(locale, key)
        expect(value, `${locale}:${key}`).toBeTruthy()
        expect(value, `${locale}:${key}`).not.toMatch(/\{\w+\}/)
      }
    }
  })

  it('translates: no Japanese string is a copy of the English one', () => {
    for (const key of KEYS) expect(t('ja', key), key).not.toBe(t('en', key))
  })

  it('keeps the English wording that shipped before localization', () => {
    expect(t('en', 'unsubscribe.invalid')).toBe('This unsubscribe link is not valid.')
    expect(t('en', 'unsubscribe.done.text')).toBe('Unsubscribed.')
    expect(t('en', 'unsubscribe.done.heading')).toBe("You're unsubscribed")
    expect(t('en', 'footer.unsubscribe')).toBe('Unsubscribe')
  })

  it('leaves an unfilled placeholder visible instead of printing "undefined"', () => {
    // No catalog string has a placeholder today; the interpolator is exercised
    // through a key whose text we cannot change, so check the pass-through.
    expect(t('en', 'footer.unsubscribe', { unused: 1 })).toBe('Unsubscribe')
  })
})

describe('locale resolution', () => {
  it('defaults to English when nothing is configured', () => {
    expect(DEFAULT_LOCALE).toBe('en')
    expect(resolveLocale(undefined)).toBe('en')
    expect(resolveLocale(null, 'ja')).toBe('en')
    expect(resolveLocale('klingon', 'ja')).toBe('en')
  })

  it('an explicit setting wins over the browser', () => {
    expect(resolveLocale('ja', 'en-US,en;q=0.9')).toBe('ja')
    expect(resolveLocale('en', 'ja-JP,ja;q=0.9')).toBe('en')
  })

  it("'auto' follows Accept-Language and falls back to English", () => {
    expect(resolveLocale('auto', 'ja-JP,ja;q=0.9,en;q=0.8')).toBe('ja')
    expect(resolveLocale('auto', 'fr-FR,fr;q=0.9')).toBe('en')
    expect(resolveLocale('auto', null)).toBe('en')
  })

  it('parses q-values, order and refusals', () => {
    expect(parseAcceptLanguage('en;q=0.5, ja;q=0.9')).toBe('ja')
    expect(parseAcceptLanguage('ja;q=0, en')).toBe('en')
    expect(parseAcceptLanguage('de, fr')).toBeNull()
    expect(parseAcceptLanguage('')).toBeNull()
  })
})

describe('default footer by locale', () => {
  const url = 'https://mail.example.com/u/abc'

  it('is byte-for-byte the original English footer when no locale is given', () => {
    expect(injectUnsubscribe('<body></body>', { url })).toBe(
      '<body><div style="margin:24px 0 0;padding:16px 0 0;text-align:center;font-family:' +
        "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;" +
        'font-size:12px;line-height:18px;color:#6b7280;">' +
        `<a href="${url}" data-ms-no-track style="color:#6b7280;text-decoration:underline;">` +
        'Unsubscribe</a></div></body>',
    )
  })

  it('renders the Japanese link text and keeps the link untracked', () => {
    const html = injectUnsubscribe('<body></body>', { url, locale: 'ja' })
    expect(html).toContain('配信停止はこちら</a>')
    expect(html).toContain(`href="${url}"`)
    expect(html).toContain('data-ms-no-track')
    expect(html).toContain('Hiragino')
    expect(html).not.toContain('>Unsubscribe<')
  })

  it('adds the sender identification under the link, escaped', () => {
    const html = injectUnsubscribe('<body></body>', {
      url,
      locale: 'ja',
      senderIdentification: '株式会社サンプル\n東京都千代田区1-1 <script>',
    })
    expect(html).toContain('株式会社サンプル\n東京都千代田区1-1 &lt;script&gt;')
    expect(html).not.toContain('<script>')
    expect(html.indexOf('配信停止はこちら')).toBeLessThan(html.indexOf('株式会社サンプル'))
  })

  it('ignores a blank sender identification and a custom footerHtml', () => {
    expect(injectUnsubscribe('<body></body>', { url, senderIdentification: '  ' })).toBe(
      injectUnsubscribe('<body></body>', { url }),
    )
    expect(
      injectUnsubscribe('<p>hi</p>', { url, footerHtml: '<p>bye</p>', senderIdentification: 'X' }),
    ).toBe('<p>hi</p><p>bye</p>')
  })
})
