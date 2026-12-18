import { readFileSync } from 'node:fs'
import { type SnsMessage, stringToSign } from '@mailysend/events'

/** A throwaway RSA key and self-signed certificate that exist only for these tests. */
export const TEST_CERT_PEM = readFileSync(
  new URL('./fixtures/sns-test-cert.pem', import.meta.url),
  'utf8',
)
const TEST_KEY_PEM = readFileSync(new URL('./fixtures/sns-test-key.pem', import.meta.url), 'utf8')

export const CERT_URL =
  'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test0000000000000000.pem'
export const TOPIC = 'arn:aws:sns:us-east-1:123456789012:mailysend-ses'

const signingKeyFor = (hash: 'SHA-1' | 'SHA-256') => {
  const body = TEST_KEY_PEM.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['sign'])
}

/** Builds a message and signs it the way SNS does, with the fixture key. */
export async function signedSns(
  fields: Partial<SnsMessage> & { Type: string; Message: string },
  version: '1' | '2' = '2',
): Promise<SnsMessage> {
  const message = {
    MessageId: crypto.randomUUID(),
    TopicArn: TOPIC,
    Timestamp: new Date().toISOString(),
    SignatureVersion: version,
    SigningCertURL: CERT_URL,
    Signature: '',
    ...(fields.Type === 'Notification'
      ? {}
      : {
          SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t',
          Token: 't',
        }),
    ...fields,
  } as SnsMessage
  const key = await signingKeyFor(version === '1' ? 'SHA-1' : 'SHA-256')
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(stringToSign(message)),
  )
  message.Signature = btoa(String.fromCharCode(...new Uint8Array(signature)))
  return message
}

export function sesBounce(
  recipient: string,
  extra: { bounceType?: string; bounceSubType?: string; diagnostic?: string } = {},
) {
  return {
    eventType: 'Bounce',
    mail: {
      messageId: 'ses-msg-1',
      timestamp: '2026-12-10T10:00:00.000Z',
      destination: [recipient],
      tags: { mailysend_id: ['email_01TESTSES0000000001'] },
    },
    bounce: {
      bounceType: extra.bounceType ?? 'Permanent',
      bounceSubType: extra.bounceSubType ?? 'General',
      timestamp: '2026-12-10T10:00:05.000Z',
      bouncedRecipients: [
        {
          emailAddress: recipient,
          status: '5.1.1',
          diagnosticCode: extra.diagnostic ?? 'smtp; 550 5.1.1 user unknown',
        },
      ],
    },
  }
}

export const sesComplaint = (recipient: string) => ({
  eventType: 'Complaint',
  mail: {
    messageId: 'ses-msg-2',
    timestamp: '2026-12-10T10:00:00.000Z',
    destination: [recipient],
    tags: { mailysend_id: ['email_01TESTSES0000000002'] },
  },
  complaint: {
    timestamp: '2026-12-10T11:00:00.000Z',
    complainedRecipients: [{ emailAddress: recipient }],
    complaintFeedbackType: 'abuse',
  },
})
