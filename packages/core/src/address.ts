/**
 * Address parsing and header construction.
 *
 * Every provider takes a different shape (`send_email` wants raw MIME, SES
 * wants structured JSON, Resend wants its own JSON), so addresses are parsed
 * once here into a neutral form and each adapter formats from that.
 */

export interface ParsedAddress {
  address: string
  name?: string
  domain: string
}

const ADDR_WITH_NAME = /^\s*(?:"([^"]*)"|([^<]*?))\s*<([^>]+)>\s*$/

export const parseAddress = (input: string): ParsedAddress | null => {
  const m = input.match(ADDR_WITH_NAME)
  const address = (m ? m[3]! : input).trim().toLowerCase()
  const at = address.lastIndexOf('@')
  if (at < 1 || at === address.length - 1) return null
  const name = m ? (m[1] ?? m[2] ?? '').trim() : ''
  return { address, domain: address.slice(at + 1), ...(name ? { name } : {}) }
}

export const parseAddresses = (input: string[] | string): ParsedAddress[] =>
  (Array.isArray(input) ? input : [input])
    .map(parseAddress)
    .filter((a): a is ParsedAddress => a !== null)

const encoder = new TextEncoder()

/** Base64 without spreading the byte array into call arguments, which overflows the stack on large input. */
const bytesToBase64 = (bytes: Uint8Array): string => {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i] as number)
  return btoa(bin)
}

/**
 * Most UTF-8 bytes one encoded-word may carry. RFC 2047 caps a word at 75
 * characters; `=?UTF-8?B?` and `?=` take 12, leaving 63 base64 characters, and
 * base64 comes in groups of four, so 60 characters, which is 45 bytes.
 */
const MAX_WORD_BYTES = 45

/**
 * RFC 2047 encoding of a header value or display name.
 *
 * Printable ASCII is returned untouched. Anything else becomes one or more
 * `=?UTF-8?B?...?=` words of at most 75 characters, separated by a single
 * space, which is what the caller's header folding turns into CRLF + space
 * where the line would otherwise run long. Words are only ever cut between
 * code points, so a multi-byte character or a surrogate pair is never split
 * across two of them, which a receiver would decode as mojibake.
 */
export const encodeWords = (value: string): string => {
  // eslint-disable-next-line no-control-regex
  if (!/[^\x20-\x7E]/.test(value)) return value
  const words: string[] = []
  let chunk: number[] = []
  const flush = () => {
    if (chunk.length === 0) return
    words.push(`=?UTF-8?B?${bytesToBase64(Uint8Array.from(chunk))}?=`)
    chunk = []
  }
  for (const char of value) {
    const bytes = encoder.encode(char)
    if (chunk.length + bytes.length > MAX_WORD_BYTES) flush()
    for (const b of bytes) chunk.push(b)
  }
  flush()
  return words.join(' ')
}

/**
 * RFC 5322 display names need quoting when they contain specials, and encoding
 * when they are not ASCII. Getting this wrong is how "José" becomes a broken
 * header that some MTAs reject outright.
 */
export const formatAddress = (a: ParsedAddress): string => {
  if (!a.name) return a.address
  // eslint-disable-next-line no-control-regex
  if (/[^\x20-\x7E]/.test(a.name)) {
    return `${encodeWords(a.name)} <${a.address}>`
  }
  return /[",;:<>@[\]\\]/.test(a.name)
    ? `"${a.name.replace(/(["\\])/g, '\\$1')}" <${a.address}>`
    : `${a.name} <${a.address}>`
}

/** The registrable domain, so `mail.shop.example.co.uk` matches a `example.co.uk` sending identity. */
export const rootDomain = (domain: string): string => {
  const parts = domain.toLowerCase().split('.')
  if (parts.length <= 2) return parts.join('.')
  // A short list beats a full public-suffix table in a Worker bundle; the cost
  // of being wrong is only that a subdomain send needs its own identity row.
  const twoLevel = [
    'co.uk',
    'com.au',
    'co.jp',
    'co.nz',
    'com.br',
    'co.in',
    'com.mx',
    'co.za',
    'com.sg',
  ]
  const last2 = parts.slice(-2).join('.')
  return twoLevel.includes(last2) ? parts.slice(-3).join('.') : last2
}

/**
 * Gmail treats `a.b+tag@gmail.com` and `ab@gmail.com` as the same mailbox.
 * Suppression must follow that, or an unsubscribe is trivially circumvented by
 * a plus tag — and worse, a complaint from one alias keeps mail flowing to the
 * other, which is exactly the pattern that gets a domain blocked.
 */
export const normalizeForSuppression = (address: string): string => {
  const [local, domain] = address.toLowerCase().split('@')
  if (!local || !domain) return address.toLowerCase()
  const gmailLike = domain === 'gmail.com' || domain === 'googlemail.com'
  let normalized = local.split('+')[0]!
  if (gmailLike) normalized = normalized.replace(/\./g, '')
  return `${normalized}@${gmailLike ? 'gmail.com' : domain}`
}

/** Recipient-provider bucket for placement analytics and per-provider throttling. */
export const recipientProvider = (domain: string): string => {
  const d = domain.toLowerCase()
  if (/^(gmail|googlemail)\.com$/.test(d)) return 'gmail'
  if (/^(outlook|hotmail|live|msn)\./.test(d) || d === 'outlook.com') return 'microsoft'
  if (/^(yahoo|ymail|rocketmail)\./.test(d) || d.startsWith('yahoo.')) return 'yahoo'
  if (d.endsWith('icloud.com') || d.endsWith('me.com') || d.endsWith('mac.com')) return 'apple'
  if (d.endsWith('protonmail.com') || d.endsWith('proton.me')) return 'proton'
  if (d.endsWith('aol.com')) return 'aol'
  if (d.endsWith('zoho.com')) return 'zoho'
  return 'other'
}
