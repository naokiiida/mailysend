/**
 * Amazon SNS message authentication, on WebCrypto only.
 *
 * SES reports bounces and complaints by publishing to an SNS topic, and SNS
 * delivers them to an HTTPS endpoint — ours. That endpoint is public and
 * unauthenticated by session, so the only thing standing between it and anybody
 * who can POST JSON is the signature SNS puts on every message. Without
 * verifying it, anyone could mint bounce events and suppress any recipient.
 *
 * What is checked, following the AWS procedure:
 *   https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 *   https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-verify-message-signature.html
 *
 *   1. `SigningCertURL` is https, on an `sns.<region>.amazonaws.com[.cn]` host,
 *      with no credentials or port. A message cannot point us at a certificate
 *      it controls.
 *   2. The certificate is fetched over TLS (never from the message body) and its
 *      public key imported.
 *   3. The string to sign is rebuilt from the message: `Name\nValue\n` pairs in
 *      byte-sort order, `Subject` only when present.
 *   4. `Signature` (base64) is verified with RSASSA-PKCS1-v1_5: SHA-1 for
 *      `SignatureVersion` 1, SHA-256 for 2.
 *
 * Deliberately NOT in this file: whether the `TopicArn` is one we expect. AWS
 * says to reject unexpected topics; that needs the workspace's configuration,
 * so the route does it before calling `verifySnsMessage`.
 *
 * Why a DER walker rather than an X.509 library: WebCrypto imports a public key
 * as SubjectPublicKeyInfo, and the SPKI is a fixed position inside every
 * certificate. Pulling it out is thirty lines and keeps this runnable on
 * Workers and Node with no dependency.
 */

/** Every field SNS can put on an HTTP(S) message that this file reads. */
export interface SnsMessage {
  Type: string
  MessageId: string
  TopicArn: string
  Message: string
  Timestamp: string
  Signature: string
  SignatureVersion: string
  SigningCertURL: string
  Subject?: string
  SubscribeURL?: string
  Token?: string
  UnsubscribeURL?: string
}

export type SnsVerifyFailure =
  | 'bad_cert_url'
  | 'unsupported_signature_version'
  | 'missing_field'
  | 'bad_timestamp'
  | 'cert_unavailable'
  | 'bad_signature'

export type SnsVerifyResult = { ok: true } | { ok: false; reason: SnsVerifyFailure; detail: string }

/** `sns.us-east-1.amazonaws.com`, `sns.cn-north-1.amazonaws.com.cn`, GovCloud, and nothing else. */
const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/

/**
 * Whether a URL taken from a message may be fetched at all.
 *
 * https only, an SNS host, no userinfo and no port. `https://sns.us-east-1.amazonaws.com.evil.test/`
 * fails the host test because the pattern is anchored; `https://evil.test/?.amazonaws.com` fails
 * because only the parsed hostname is inspected.
 */
export function isSnsUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    SNS_HOST.test(url.hostname)
  )
}

/** A signing certificate URL is an SNS URL that names a `.pem`. */
export const isSigningCertUrl = (value: string): boolean =>
  isSnsUrl(value) && new URL(value).pathname.toLowerCase().endsWith('.pem')

const BASE_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const
const CONFIRMATION_FIELDS = [
  'Message',
  'MessageId',
  'SubscribeURL',
  'Timestamp',
  'Token',
  'TopicArn',
  'Type',
] as const

/**
 * The exact bytes SNS signed.
 *
 * Notification: Message, MessageId, Subject (if present), Timestamp, TopicArn, Type.
 * Subscription/UnsubscribeConfirmation: Message, MessageId, SubscribeURL, Timestamp,
 * Token, TopicArn, Type. Each as `Name\nValue\n`, in that (alphabetical) order.
 */
export function stringToSign(message: SnsMessage): string {
  const confirmation =
    message.Type === 'SubscriptionConfirmation' || message.Type === 'UnsubscribeConfirmation'
  const fields = confirmation ? CONFIRMATION_FIELDS : BASE_FIELDS
  let out = ''
  for (const name of fields) {
    const value = (message as unknown as Record<string, unknown>)[name]
    if (value === undefined || value === null) {
      // Subject is the only optional field, and only on a Notification.
      if (name === 'Subject') continue
      throw new Error(`missing field ${name}`)
    }
    if (typeof value !== 'string') throw new Error(`field ${name} is not a string`)
    out += `${name}\n${value}\n`
  }
  return out
}

// --- DER ------------------------------------------------------------------

/** Bytes backed by a plain ArrayBuffer, which is what WebCrypto's `BufferSource` requires. */
type Bytes = Uint8Array<ArrayBuffer>

interface Tlv {
  tag: number
  /** Offset of the tag byte. */
  start: number
  /** Offset of the first content byte. */
  body: number
  /** Offset one past the last content byte. */
  end: number
}

function readTlv(buf: Uint8Array, offset: number): Tlv {
  if (offset + 2 > buf.length) throw new Error('truncated DER')
  const tag = buf[offset]!
  const first = buf[offset + 1]!
  let length = first
  let body = offset + 2
  if (first & 0x80) {
    const count = first & 0x7f
    if (count === 0 || count > 4) throw new Error('unsupported DER length')
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + (buf[body + i] ?? 0)
    body += count
  }
  const end = body + length
  if (end > buf.length) throw new Error('truncated DER')
  return { tag, start: offset, body, end }
}

/**
 * The SubjectPublicKeyInfo inside an X.509 certificate, as the DER bytes
 * `crypto.subtle.importKey('spki', …)` wants.
 *
 * Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signature }
 * TBSCertificate ::= SEQUENCE { [0] version OPTIONAL, serialNumber, signature,
 *   issuer, validity, subject, subjectPublicKeyInfo, … }
 */
export function spkiFromCertificate(der: Uint8Array): Bytes {
  const cert = readTlv(der, 0)
  if (cert.tag !== 0x30) throw new Error('certificate is not a SEQUENCE')
  const tbs = readTlv(der, cert.body)
  if (tbs.tag !== 0x30) throw new Error('tbsCertificate is not a SEQUENCE')

  let cursor = tbs.body
  let element = readTlv(der, cursor)
  if (element.tag === 0xa0) {
    cursor = element.end
    element = readTlv(der, cursor)
  }
  // serialNumber, signature, issuer, validity, subject — then the key.
  for (let skipped = 0; skipped < 5; skipped++) {
    cursor = element.end
    element = readTlv(der, cursor)
  }
  if (element.tag !== 0x30) throw new Error('subjectPublicKeyInfo is not a SEQUENCE')
  return der.slice(element.start, element.end)
}

/** `-----BEGIN CERTIFICATE-----` … to DER. Takes the first certificate in the file. */
export function pemToDer(pem: string): Bytes {
  const match = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/)
  if (!match) throw new Error('no certificate in PEM')
  const binary = atob(match[1]!.replace(/\s+/g, ''))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

// --- certificate fetch ------------------------------------------------------

export type CertFetcher = (url: string) => Promise<string>

const CERT_TTL_MS = 6 * 60 * 60 * 1000
const CERT_CACHE_MAX = 16
const certCache = new Map<string, { spki: Bytes; at: number }>()

/** Test seam: forget every cached certificate. */
export const clearSnsCertCache = (): void => certCache.clear()

/**
 * Fetches the certificate PEM. `redirect: 'error'` because a validated SNS host
 * that redirects somewhere else is exactly the escape this check exists to stop.
 */
export const fetchCertPem: CertFetcher = async (url) => {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
    headers: { accept: 'application/x-pem-file, text/plain, */*' },
  })
  if (!response.ok) throw new Error(`certificate fetch answered ${response.status}`)
  return response.text()
}

async function signingKey(certUrl: string, fetcher: CertFetcher, now: number): Promise<Bytes> {
  const cached = certCache.get(certUrl)
  if (cached && now - cached.at < CERT_TTL_MS) return cached.spki
  const spki = spkiFromCertificate(pemToDer(await fetcher(certUrl)))
  if (certCache.size >= CERT_CACHE_MAX) certCache.delete(certCache.keys().next().value as string)
  certCache.set(certUrl, { spki, at: now })
  return spki
}

// --- verify -----------------------------------------------------------------

/** A confirmation token is good for three days; older than that is not one we should act on. */
const CONFIRMATION_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000
/** Clock skew we tolerate on a timestamp from the future. */
const FUTURE_SKEW_MS = 10 * 60 * 1000

export interface VerifyOptions {
  fetchCert?: CertFetcher
  now?: number
}

/**
 * Verifies one SNS message. Never throws: a message that cannot be verified is a
 * `{ ok: false }`, and the caller turns that into a 4xx.
 *
 * Timestamps: a message dated in the future is rejected. A *Notification* is not
 * rejected for being old — SNS retries a failing endpoint for a long time, and
 * every event this produces has a deterministic id that is deduplicated, so a
 * late replay is harmless and a clock-based rejection would lose real bounces.
 * Confirmations are the exception, because acting on a stale token is the one
 * thing here with a side effect on the caller's account.
 */
export async function verifySnsMessage(
  message: SnsMessage,
  options: VerifyOptions = {},
): Promise<SnsVerifyResult> {
  const now = options.now ?? Date.now()
  const fail = (reason: SnsVerifyFailure, detail: string): SnsVerifyResult => ({
    ok: false,
    reason,
    detail,
  })

  if (typeof message.SigningCertURL !== 'string' || !isSigningCertUrl(message.SigningCertURL)) {
    return fail('bad_cert_url', 'SigningCertURL is not an https Amazon SNS certificate URL.')
  }

  const hash =
    message.SignatureVersion === '1' ? 'SHA-1' : message.SignatureVersion === '2' ? 'SHA-256' : null
  if (!hash) {
    return fail(
      'unsupported_signature_version',
      `SignatureVersion ${String(message.SignatureVersion)} is not 1 or 2.`,
    )
  }

  const stamp = Date.parse(message.Timestamp)
  if (!Number.isFinite(stamp)) return fail('bad_timestamp', 'Timestamp is not a date.')
  if (stamp - now > FUTURE_SKEW_MS) return fail('bad_timestamp', 'Timestamp is in the future.')
  const confirmation =
    message.Type === 'SubscriptionConfirmation' || message.Type === 'UnsubscribeConfirmation'
  if (confirmation && now - stamp > CONFIRMATION_MAX_AGE_MS) {
    return fail('bad_timestamp', 'Confirmation is older than its token lifetime.')
  }

  let data: Bytes
  try {
    data = new TextEncoder().encode(stringToSign(message))
  } catch (err) {
    return fail('missing_field', err instanceof Error ? err.message : 'a required field is missing')
  }

  let signature: Bytes
  try {
    const binary = atob(String(message.Signature))
    signature = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) signature[i] = binary.charCodeAt(i)
  } catch {
    return fail('bad_signature', 'Signature is not base64.')
  }

  let spki: Bytes
  try {
    spki = await signingKey(message.SigningCertURL, options.fetchCert ?? fetchCertPem, now)
  } catch (err) {
    return fail(
      'cert_unavailable',
      `Could not load the signing certificate: ${err instanceof Error ? err.message : 'unknown error'}`,
    )
  }

  try {
    const key = await crypto.subtle.importKey(
      'spki',
      spki,
      { name: 'RSASSA-PKCS1-v1_5', hash },
      false,
      ['verify'],
    )
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data)
    return valid ? { ok: true } : fail('bad_signature', 'The signature does not match the message.')
  } catch {
    return fail('bad_signature', 'The signature could not be verified.')
  }
}
