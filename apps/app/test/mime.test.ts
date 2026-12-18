import { verifySignature } from '@mailysend/core'
import { buildMime, buildSignedMime } from '@mailysend/providers'
import { describe, expect, it } from 'vitest'

/**
 * RFC 2047 header encoding.
 *
 * One encoded-word may be at most 75 characters, so a Japanese subject of any
 * real length must become several words. These tests decode what was emitted
 * rather than comparing against a fixture, because the property that matters is
 * that a receiver reconstructs the original text.
 */

const CRLF = '\r\n'

const base = {
  emailId: 'em_mime1',
  workspaceId: 'ws_1',
  from: { address: 'ana@example.com', name: 'Ana', domain: 'example.com' },
  to: [{ address: 'bo@example.net', domain: 'example.net' }],
  text: 'Body.',
}

const build = (over: Record<string, unknown> = {}) =>
  buildMime({ ...base, subject: 'x', ...over } as never, { date: new Date(0) })

/** The unfolded value of one header, as a receiver would see it. */
const headerBlock = (raw: string) => raw.slice(0, raw.indexOf(`${CRLF}${CRLF}`))
const rawHeader = (raw: string, name: string): string => {
  const m = headerBlock(raw).match(new RegExp(`^${name}:.*(?:\\r\\n[ \\t].*)*`, 'im'))
  if (!m) throw new Error(`no ${name} header`)
  return m[0]
}

const WORD = /=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=/g
const decodeWords = (value: string): string => {
  const bytes: number[] = []
  for (const m of value.matchAll(WORD)) {
    for (const ch of atob(m[1]!)) bytes.push(ch.charCodeAt(0))
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))
}

/** Decodes each word on its own: a split inside a character throws here. */
const decodeEachWord = (value: string): string[] =>
  [...value.matchAll(WORD)].map((m) => {
    const bytes = Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  })

const expectLegal = (raw: string, name: string, original: string) => {
  const header = rawHeader(raw, name)
  for (const line of header.split(CRLF)) expect(line.length).toBeLessThanOrEqual(78)
  const words = header.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? []
  expect(words.length).toBeGreaterThan(0)
  for (const w of words) expect(w.length).toBeLessThanOrEqual(75)
  // Every word decodes on its own, so none was cut inside a character.
  expect(decodeEachWord(header).join('')).toBe(original)
  return header
}

describe('RFC 2047 subject encoding', () => {
  it('leaves printable ASCII untouched', () => {
    expect(rawHeader(build({ subject: 'Hello, world' }), 'Subject')).toBe('Subject: Hello, world')
  })

  it('splits a 100-character Japanese subject into legal encoded-words', () => {
    const subject = 'あいうえおかきくけこ'.repeat(10)
    expect(subject.length).toBe(100)
    const header = expectLegal(build({ subject }), 'Subject', subject)
    expect((header.match(/=\?UTF-8/g) ?? []).length).toBeGreaterThan(1)
  })

  it('stays correct on both sides of the single-word boundary', () => {
    // 45 bytes is the most one 75-character word holds: 15 three-byte characters.
    for (const n of [14, 15, 16, 17, 30, 31]) {
      const subject = 'あ'.repeat(n)
      expectLegal(build({ subject }), 'Subject', subject)
    }
    const fits = rawHeader(build({ subject: 'あ'.repeat(15) }), 'Subject')
    expect((fits.match(/=\?UTF-8/g) ?? []).length).toBe(1)
    const spills = rawHeader(build({ subject: 'あ'.repeat(16) }), 'Subject')
    expect((spills.match(/=\?UTF-8/g) ?? []).length).toBe(2)
  })

  it('never splits a four-byte emoji or a surrogate pair', () => {
    // 'あ' x 14 is 42 bytes; the 4-byte emoji would straddle byte 45.
    for (let pad = 0; pad < 50; pad++) {
      const subject = `${'a'.repeat(pad)}😀${'い'.repeat(3)}😀`
      expectLegal(build({ subject }), 'Subject', subject)
    }
    const subject = `${'あ'.repeat(14)}😀`
    const words = decodeEachWord(rawHeader(build({ subject }), 'Subject'))
    expect(words).toContain('😀')
  })

  it('handles mixed ASCII and Japanese', () => {
    const subject =
      '【Summer Sale】今すぐチェック! Up to 50% off 全商品対象 - limited time only 本日限り'
    expectLegal(build({ subject }), 'Subject', subject)
  })

  it('encodes long display names in From, To and Reply-To', () => {
    const name = '株式会社メイリーセンド 営業部 山田太郎 カスタマーサポート担当'
    const addr = (a: string, d: string) => ({ address: a, name, domain: d })
    const raw = build({
      from: addr('ana@example.com', 'example.com'),
      to: [addr('bo@example.net', 'example.net')],
      replyTo: [addr('re@example.org', 'example.org')],
    })
    for (const h of ['From', 'To', 'Reply-To']) {
      const header = rawHeader(raw, h)
      for (const line of header.split(CRLF)) expect(line.length).toBeLessThanOrEqual(78)
      for (const w of header.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? []) {
        expect(w.length).toBeLessThanOrEqual(75)
      }
      expect(decodeWords(header)).toBe(name)
      expect(header).toMatch(/<[a-z]+@example\.(com|net|org)>$/)
    }
  })

  it('encodes custom headers the same way', () => {
    const value = 'キャンペーン'.repeat(8)
    const raw = build({ headers: { 'X-Campaign': value } })
    expectLegal(raw, 'X-Campaign', value)
  })

  it('does not overflow the stack on a very large value', () => {
    const subject = 'あ'.repeat(200_000)
    expect(() => build({ subject })).not.toThrow()
  })

  it('keeps a folded Subject verifiable under DKIM', async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
    const b64 = async (k: CryptoKey, f: 'pkcs8' | 'spki') =>
      btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey(f, k))))
    const privateKey = await b64(pair.privateKey, 'pkcs8')
    const publicKey = await b64(pair.publicKey, 'spki')
    const subject = '【重要】春の新生活応援キャンペーン開催のお知らせ 全商品が最大50%オフ'.repeat(2)
    const raw = await buildSignedMime({
      ...base,
      subject,
      from: {
        address: 'ana@example.com',
        name: '山田太郎 株式会社メイリーセンド営業部',
        domain: 'example.com',
      },
      dkim: { domain: 'example.com', selector: 'ms1', privateKey },
    } as never)
    expect(raw).toContain('DKIM-Signature:')
    expectLegal(raw, 'Subject', subject)
    await expect(verifySignature(raw, publicKey)).resolves.toEqual({ valid: true })
  }, 30_000)
})
