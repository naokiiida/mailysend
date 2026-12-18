/**
 * Recipient-facing strings.
 *
 * What the *recipient* of a message sees — the unsubscribe page, the footer
 * link, the preference-centre defaults — as opposed to the operator's
 * dashboard. Two locales, no runtime dependency: a typed catalog and a
 * ten-line interpolator, because the set is small and every string here ends
 * up in a message that may be read years after the deployment that sent it.
 *
 * English is the default everywhere. A workspace opts into another locale with
 * the `recipient_locale` setting, so existing deployments render exactly what
 * they rendered before this module existed.
 *
 * Adding a locale: add it to `LOCALES`, add a catalog next to `ja`. The
 * `Catalog` type makes a missing key a compile error, and the catalog test
 * makes an empty one a test failure.
 */

export const LOCALES = ['en', 'ja'] as const
export type Locale = (typeof LOCALES)[number]
export const DEFAULT_LOCALE: Locale = 'en'

const en = {
  // --- unsubscribe -----------------------------------------------------------
  'unsubscribe.invalid': 'This unsubscribe link is not valid.',
  'unsubscribe.invalid.title': 'Link not valid',
  'unsubscribe.invalid.heading': "This link doesn't work",
  'unsubscribe.invalid.body':
    'This unsubscribe link is not valid. Check that the whole link was copied from the email, then try again.',
  /** Plain-text body of the RFC 8058 one-click response. */
  'unsubscribe.done.text': 'Unsubscribed.',
  'unsubscribe.confirm.title': 'Unsubscribe',
  'unsubscribe.confirm.heading': 'Unsubscribe from these emails?',
  'unsubscribe.confirm.body':
    'Press the button to stop receiving messages from this sender. Nothing changes until you do.',
  'unsubscribe.confirm.button': 'Unsubscribe',
  'unsubscribe.done.title': 'Unsubscribed',
  'unsubscribe.done.heading': "You're unsubscribed",
  'unsubscribe.done.body':
    "You won't receive further messages from this sender. It can take a few minutes for anything already queued to stop.",
  // --- footer ----------------------------------------------------------------
  'footer.unsubscribe': 'Unsubscribe',
  // --- preference centre defaults --------------------------------------------
  'preferences.headline': 'Choose what you hear about',
  'preferences.body':
    'Pick the emails you want. You can change this at any time, and unsubscribing from everything is always one click away.',
  'preferences.topic.product.name': 'Product updates',
  'preferences.topic.product.description':
    'New features and changes that affect how you use the product.',
  'preferences.topic.news.name': 'Company news',
  'preferences.topic.news.description': 'Occasional announcements from the company.',
} as const

export type MessageKey = keyof typeof en
type Catalog = Record<MessageKey, string>

const ja: Catalog = {
  'unsubscribe.invalid': 'この配信停止リンクは無効です。',
  'unsubscribe.invalid.title': 'リンクが無効です',
  'unsubscribe.invalid.heading': 'このリンクは使えません',
  'unsubscribe.invalid.body':
    'この配信停止リンクは無効です。メール内のリンクが途中で切れていないか確認のうえ、もう一度お試しください。',
  'unsubscribe.done.text': '配信を停止しました。',
  'unsubscribe.confirm.title': '配信停止',
  'unsubscribe.confirm.heading': 'メールの配信を停止しますか？',
  'unsubscribe.confirm.body': 'ボタンを押すと、この送信元からのメールが届かなくなります。',
  'unsubscribe.confirm.button': '配信を停止する',
  'unsubscribe.done.title': '配信停止の完了',
  'unsubscribe.done.heading': '配信を停止しました',
  'unsubscribe.done.body':
    '今後、この送信元からのメールは届きません。すでに配信準備中のメールは、届く場合があります。',
  'footer.unsubscribe': '配信停止はこちら',
  'preferences.headline': '受け取るメールを選択してください',
  'preferences.body':
    '受け取りたいメールを選んでください。設定はいつでも変更できます。すべての配信を停止することも、ワンクリックでできます。',
  'preferences.topic.product.name': '製品のお知らせ',
  'preferences.topic.product.description': '新機能や、ご利用方法に関わる変更をお知らせします。',
  'preferences.topic.news.name': '会社からのお知らせ',
  'preferences.topic.news.description': 'ときどき、会社からのお知らせをお送りします。',
}

const CATALOGS: Record<Locale, Catalog> = { en, ja }

export const isLocale = (value: unknown): value is Locale =>
  typeof value === 'string' && (LOCALES as readonly string[]).includes(value)

/**
 * Look a string up. `{name}` placeholders are filled from `vars`; one that has
 * no value is left in place rather than rendered as "undefined", so a typo in a
 * call site is visible on the page instead of silently blank.
 */
export function t(locale: Locale, key: MessageKey, vars?: Record<string, string | number>): string {
  const template = CATALOGS[locale]?.[key] ?? CATALOGS[DEFAULT_LOCALE][key]
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole,
  )
}

/**
 * Best supported locale for an `Accept-Language` header, or `null` when the
 * header names none we have. Primary subtag only (`ja-JP` → `ja`), highest
 * `q` first; a `q=0` entry is an explicit refusal and is skipped.
 */
export function parseAcceptLanguage(header: string | null | undefined): Locale | null {
  if (!header) return null
  const ranked = header
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';')
      const q = params.map((p) => /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(p)?.[1]).find(Boolean)
      return { primary: tag.trim().toLowerCase().split('-')[0] ?? '', q: q ? Number(q) : 1, index }
    })
    .filter((entry) => entry.q > 0 && Number.isFinite(entry.q))
    .sort((a, b) => b.q - a.q || a.index - b.index)
  for (const { primary } of ranked) if (isLocale(primary)) return primary
  return null
}

/**
 * The workspace's `recipient_locale` setting decides.
 *
 *   - `'en'` / `'ja'` — that locale, always.
 *   - `'auto'` — follow the reader's `Accept-Language` (only a page has one;
 *     a message has no reader yet, so mail falls back to the default).
 *   - unset or unrecognised — the default, English.
 */
export function resolveLocale(setting: unknown, acceptLanguage?: string | null): Locale {
  if (isLocale(setting)) return setting
  if (setting === 'auto') return parseAcceptLanguage(acceptLanguage) ?? DEFAULT_LOCALE
  return DEFAULT_LOCALE
}
