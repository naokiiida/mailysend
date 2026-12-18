import { clearSnsCertCache, isSnsUrl, stringToSign, verifySnsMessage } from '@mailysend/events'
import { beforeEach, describe, expect, it } from 'vitest'
import { CERT_URL, signedSns, TEST_CERT_PEM } from './sns-helpers.ts'

const fetchCert = async () => TEST_CERT_PEM

beforeEach(() => clearSnsCertCache())

describe('SNS signature verification', () => {
  it.each(['1', '2'] as const)(
    'accepts a correctly signed SignatureVersion %s message',
    async (v) => {
      const message = await signedSns({ Type: 'Notification', Message: '{"a":1}' }, v)
      await expect(verifySnsMessage(message, { fetchCert })).resolves.toEqual({ ok: true })
    },
  )

  it('rejects a message whose body was altered after signing', async () => {
    const message = await signedSns({ Type: 'Notification', Message: '{"a":1}' })
    const result = await verifySnsMessage({ ...message, Message: '{"a":2}' }, { fetchCert })
    expect(result).toMatchObject({ ok: false, reason: 'bad_signature' })
  })

  it('rejects a signature made with the other hash version', async () => {
    const message = await signedSns({ Type: 'Notification', Message: 'x' }, '1')
    const result = await verifySnsMessage({ ...message, SignatureVersion: '2' }, { fetchCert })
    expect(result).toMatchObject({ ok: false, reason: 'bad_signature' })
  })

  it('rejects an unknown SignatureVersion', async () => {
    const message = await signedSns({ Type: 'Notification', Message: 'x' })
    const result = await verifySnsMessage({ ...message, SignatureVersion: '3' }, { fetchCert })
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_signature_version' })
  })

  it('rejects a timestamp from the future', async () => {
    const message = await signedSns({
      Type: 'Notification',
      Message: 'x',
      Timestamp: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const result = await verifySnsMessage(message, { fetchCert })
    expect(result).toMatchObject({ ok: false, reason: 'bad_timestamp' })
  })

  it('accepts an old Notification but rejects an old SubscriptionConfirmation', async () => {
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString()
    const notification = await signedSns({ Type: 'Notification', Message: 'x', Timestamp: old })
    await expect(verifySnsMessage(notification, { fetchCert })).resolves.toEqual({ ok: true })
    const confirmation = await signedSns({
      Type: 'SubscriptionConfirmation',
      Message: 'x',
      Timestamp: old,
    })
    await expect(verifySnsMessage(confirmation, { fetchCert })).resolves.toMatchObject({
      ok: false,
      reason: 'bad_timestamp',
    })
  })

  it('verifies a SubscriptionConfirmation over its own field set', async () => {
    const message = await signedSns({ Type: 'SubscriptionConfirmation', Message: 'confirm me' })
    expect(stringToSign(message)).toContain('SubscribeURL\n')
    expect(stringToSign(message)).toContain('Token\nt\n')
    await expect(verifySnsMessage(message, { fetchCert })).resolves.toEqual({ ok: true })
  })

  it('includes Subject in the signed string only when present', async () => {
    const without = await signedSns({ Type: 'Notification', Message: 'x' })
    expect(stringToSign(without)).not.toContain('Subject')
    const withSubject = await signedSns({ Type: 'Notification', Message: 'x', Subject: 'hi' })
    expect(stringToSign(withSubject)).toContain('Subject\nhi\n')
    await expect(verifySnsMessage(withSubject, { fetchCert })).resolves.toEqual({ ok: true })
  })

  it('reports an unfetchable certificate as cert_unavailable, not a bad signature', async () => {
    const message = await signedSns({ Type: 'Notification', Message: 'x' })
    const result = await verifySnsMessage(message, {
      fetchCert: async () => {
        throw new Error('network down')
      },
    })
    expect(result).toMatchObject({ ok: false, reason: 'cert_unavailable' })
  })

  it('never fetches a certificate from a non-SNS host', async () => {
    const message = await signedSns({ Type: 'Notification', Message: 'x' })
    let fetched = false
    const spy = async () => {
      fetched = true
      return TEST_CERT_PEM
    }
    for (const url of [
      'https://sns.us-east-1.amazonaws.com.evil.test/cert.pem',
      'https://evil.test/sns.us-east-1.amazonaws.com/cert.pem',
      'http://sns.us-east-1.amazonaws.com/cert.pem',
      'https://sns.us-east-1.amazonaws.com:8443/cert.pem',
      'https://user@sns.us-east-1.amazonaws.com/cert.pem',
      'https://sns.us-east-1.amazonaws.com/cert.txt',
      'https://s3.us-east-1.amazonaws.com/cert.pem',
    ]) {
      const result = await verifySnsMessage({ ...message, SigningCertURL: url }, { fetchCert: spy })
      expect(result, url).toMatchObject({ ok: false, reason: 'bad_cert_url' })
    }
    expect(fetched).toBe(false)
  })

  it('accepts only SNS hostnames in isSnsUrl', () => {
    expect(isSnsUrl(CERT_URL)).toBe(true)
    expect(isSnsUrl('https://sns.cn-north-1.amazonaws.com.cn/x')).toBe(true)
    expect(isSnsUrl('https://sns.us-east-1.amazonaws.com.evil.test/x')).toBe(false)
    expect(isSnsUrl('https://evilsns.us-east-1.amazonaws.com/x')).toBe(false)
    expect(isSnsUrl('not a url')).toBe(false)
  })
})
