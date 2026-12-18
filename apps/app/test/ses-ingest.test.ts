import { clearSnsCertCache } from '@mailysend/events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeEventQueue } from '../src/server/consumers/events.ts'
import { harness } from './harness.ts'
import {
  CERT_URL,
  sesBounce,
  sesComplaint,
  signedSns,
  TEST_CERT_PEM,
  TOPIC,
} from './sns-helpers.ts'

const CONFIRM_URL = 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t'

/** Answers the certificate fetch; records every other fetch (the confirmation GET). */
function stubFetch(confirmStatus = 200) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(url)
    if (url === CERT_URL) return new Response(TEST_CERT_PEM)
    return new Response('ok', { status: confirmStatus })
  })
  return calls
}

// The verifier caches certificates per URL for the process; tests must not share that.
beforeEach(() => clearSnsCertCache())
afterEach(() => vi.unstubAllGlobals())

async function ingestHarness(opts: { env?: boolean; config?: boolean } = {}) {
  const sent: unknown[] = []
  const h = await harness({
    EVENTS_QUEUE: { send: async (m: unknown) => void sent.push(m), sendBatch: async () => {} },
    ...(opts.env === false ? {} : { SES_SNS_TOPIC_ARN: TOPIC }),
  } as never)
  if (opts.config) {
    await h.sql
      .prepare(
        `INSERT INTO provider_configs (id, workspace_id, provider, enabled, config, created_at, updated_at)
         VALUES ('pc_1','ws_default','ses',1,?,?,?)`,
      )
      .bind(
        JSON.stringify({ sns_topic_arn: TOPIC }),
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .run()
  }
  const post = (body: unknown) =>
    h.fetch('/v1/ingest/ses', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  return { h, sent, post }
}

describe('POST /v1/ingest/ses', () => {
  it('queues a verified notification as an ses event for the topic’s workspace', async () => {
    stubFetch()
    const { sent, post } = await ingestHarness()
    const notification = sesBounce('gone@example.net')
    const res = await post(
      await signedSns({ Type: 'Notification', Message: JSON.stringify(notification) }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'queued' })
    expect(sent).toEqual([{ source: 'ses', workspace_id: 'ws_default', payload: notification }])
  })

  it('allows a topic configured on the provider row, without the env var', async () => {
    stubFetch()
    const { sent, post } = await ingestHarness({ env: false, config: true })
    const res = await post(
      await signedSns({
        Type: 'Notification',
        Message: JSON.stringify(sesBounce('a@example.net')),
      }),
    )
    expect(res.status).toBe(200)
    expect(sent).toHaveLength(1)
  })

  it('refuses every message when no topic is configured, before fetching a certificate', async () => {
    const calls = stubFetch()
    const { sent, post } = await ingestHarness({ env: false })
    const res = await post(await signedSns({ Type: 'Notification', Message: '{}' }))
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'topic_not_allowed' })
    expect(calls).toEqual([])
    expect(sent).toEqual([])
  })

  it('refuses a validly signed message from a topic that is not allow-listed', async () => {
    const calls = stubFetch()
    const { sent, post } = await ingestHarness()
    const other = await signedSns({
      Type: 'Notification',
      Message: JSON.stringify(sesBounce('a@example.net')),
      TopicArn: 'arn:aws:sns:us-east-1:999999999999:someone-elses',
    })
    const res = await post(other)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'topic_not_allowed' })
    expect(calls).toEqual([])
    expect(sent).toEqual([])
  })

  it('refuses a forged signature with 403 and queues nothing', async () => {
    stubFetch()
    const { sent, post } = await ingestHarness()
    const message = await signedSns({
      Type: 'Notification',
      Message: JSON.stringify(sesBounce('a@example.net')),
    })
    const res = await post({ ...message, Message: JSON.stringify(sesBounce('victim@example.com')) })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'sns_bad_signature' })
    expect(sent).toEqual([])
  })

  it('refuses a SigningCertURL on another host without fetching it', async () => {
    const calls = stubFetch()
    const { post } = await ingestHarness()
    const message = await signedSns({ Type: 'Notification', Message: '{}' })
    const res = await post({ ...message, SigningCertURL: 'https://evil.test/cert.pem' })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'sns_bad_cert_url' })
    expect(calls).toEqual([])
  })

  it('answers 503 when the certificate cannot be fetched, so SNS retries', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline')
    })
    const { post } = await ingestHarness()
    const res = await post(await signedSns({ Type: 'Notification', Message: '{}' }))
    expect(res.status).toBe(503)
  })

  it('rejects malformed bodies', async () => {
    const { post } = await ingestHarness()
    expect((await post('not json')).status).toBe(400)
    expect((await post({ Type: 'Notification' })).status).toBe(400)
  })

  it('confirms a subscription for an allow-listed topic with a valid SNS URL', async () => {
    const calls = stubFetch()
    const { post } = await ingestHarness()
    const res = await post(
      await signedSns({
        Type: 'SubscriptionConfirmation',
        Message: 'm',
        SubscribeURL: CONFIRM_URL,
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'subscription_confirmed' })
    expect(calls).toContain(CONFIRM_URL)
  })

  it('does not fetch a SubscribeURL that is not an SNS URL, even when signed', async () => {
    const calls = stubFetch()
    const { post } = await ingestHarness()
    const res = await post(
      await signedSns({
        Type: 'SubscriptionConfirmation',
        Message: 'm',
        SubscribeURL: 'https://evil.test/confirm',
      }),
    )
    expect(res.status).toBe(400)
    expect(calls).not.toContain('https://evil.test/confirm')
  })

  it('does not confirm a subscription for a topic that is not allow-listed', async () => {
    const calls = stubFetch()
    const { post } = await ingestHarness()
    const res = await post(
      await signedSns({
        Type: 'SubscriptionConfirmation',
        Message: 'm',
        SubscribeURL: CONFIRM_URL,
        TopicArn: 'arn:aws:sns:us-east-1:999999999999:other',
      }),
    )
    expect(res.status).toBe(403)
    expect(calls).not.toContain(CONFIRM_URL)
  })

  it('reports a failed confirmation as 502', async () => {
    stubFetch(500)
    const { post } = await ingestHarness()
    const res = await post(
      await signedSns({
        Type: 'SubscriptionConfirmation',
        Message: 'm',
        SubscribeURL: CONFIRM_URL,
      }),
    )
    expect(res.status).toBe(502)
  })

  it('ignores an UnsubscribeConfirmation', async () => {
    const calls = stubFetch()
    const { sent, post } = await ingestHarness()
    const res = await post(
      await signedSns({ Type: 'UnsubscribeConfirmation', Message: 'm', SubscribeURL: CONFIRM_URL }),
    )
    expect(await res.json()).toMatchObject({ status: 'ignored' })
    expect(calls).not.toContain(CONFIRM_URL)
    expect(sent).toEqual([])
  })

  it('acknowledges SES housekeeping notices without queueing them', async () => {
    stubFetch()
    const { sent, post } = await ingestHarness()
    const res = await post(
      await signedSns({
        Type: 'Notification',
        Message: JSON.stringify({ Event: 'AmazonSnsSubscriptionSucceeded' }),
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ignored' })
    expect(sent).toEqual([])
  })
})

describe('SES events in the consumer', () => {
  async function run(h: Awaited<ReturnType<typeof harness>>, payload: unknown) {
    const ack = vi.fn()
    const retry = vi.fn()
    await consumeEventQueue(
      {
        queue: 'ms-events',
        messages: [
          {
            id: 'q1',
            timestamp: new Date(),
            attempts: 1,
            body: { source: 'ses', workspace_id: 'ws_default', payload },
            ack,
            retry,
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      },
      h.env,
    )
    expect(retry).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledOnce()
  }

  async function contact(h: Awaited<ReturnType<typeof harness>>, email: string) {
    const now = new Date().toISOString()
    await h.sql
      .prepare(
        `INSERT INTO audiences (id, workspace_id, name, created_at) VALUES ('aud_1','ws_default','All',?)`,
      )
      .bind(now)
      .run()
    await h.sql
      .prepare(
        `INSERT INTO contacts (id, workspace_id, audience_id, email, created_at, updated_at)
         VALUES ('con_1','ws_default','aud_1',?,?,?)`,
      )
      .bind(email, now, now)
      .run()
  }

  const suppression = (h: Awaited<ReturnType<typeof harness>>, email: string) =>
    h.sql
      .prepare('SELECT reason, expires_at FROM suppressions WHERE workspace_id = ? AND email = ?')
      .bind('ws_default', email)
      .first<{ reason: string; expires_at: string | null }>()

  it('suppresses a permanent bounce permanently, in D1 and in the namespace the send path reads', async () => {
    const h = await harness()
    await run(h, sesBounce('gone@example.net'))
    await expect(suppression(h, 'gone@example.net')).resolves.toEqual({
      reason: 'hard_bounce',
      expires_at: null,
    })
    expect(await h.env.SUPPRESSIONS.get('sup:ws_default:gone@example.net')).not.toBeNull()
    expect(await h.env.CACHE.get('sup:ws_default:gone@example.net')).toBeNull()
  })

  it('treats a Permanent bounce as permanent even when the diagnostic text sounds like spam', async () => {
    const h = await harness()
    await run(
      h,
      sesBounce('blocked@example.net', { diagnostic: 'smtp; 550 5.7.1 message rejected as spam' }),
    )
    await expect(suppression(h, 'blocked@example.net')).resolves.toEqual({
      reason: 'hard_bounce',
      expires_at: null,
    })
  })

  it('does not suppress a transient mailbox-full bounce for good', async () => {
    const h = await harness()
    await run(
      h,
      sesBounce('full@example.net', {
        bounceType: 'Transient',
        bounceSubType: 'MailboxFull',
        diagnostic: 'smtp; 452 4.2.2 mailbox full',
      }),
    )
    const held = await suppression(h, 'full@example.net')
    expect(held?.expires_at ?? 'none').not.toBeNull()
  })

  it('suppresses a complaint and unsubscribes the matching contact', async () => {
    const h = await harness()
    await contact(h, 'Annoyed@Example.net')
    await run(h, sesComplaint('annoyed@example.net'))
    await expect(suppression(h, 'annoyed@example.net')).resolves.toMatchObject({
      reason: 'complaint',
      expires_at: null,
    })
    expect(await h.env.SUPPRESSIONS.get('sup:ws_default:annoyed@example.net')).not.toBeNull()
    const row = await h.sql
      .prepare(`SELECT unsubscribed, unsubscribed_at FROM contacts WHERE id = 'con_1'`)
      .first<{ unsubscribed: number; unsubscribed_at: string | null }>()
    expect(row?.unsubscribed).toBe(1)
    expect(row?.unsubscribed_at).not.toBeNull()
  })

  it('finds the message by SES message id when the tag and header are missing', async () => {
    const h = await harness()
    const now = new Date().toISOString()
    await h.sql
      .prepare(
        `INSERT INTO messages (id, workspace_id, from_address, to_addresses, subject, status, state_rank, provider, provider_message_id, environment, created_at)
         VALUES ('email_01TESTSESFALLBACK01','ws_default','a@acme.dev','["x@example.net"]','s','sent',20,'ses','ses-msg-1','live',?)`,
      )
      .bind(now)
      .run()
    const bare = sesBounce('x@example.net') as { mail: { tags?: unknown } }
    bare.mail.tags = undefined
    await run(h, bare)
    const msg = await h.sql
      .prepare(`SELECT status FROM messages WHERE id = 'email_01TESTSESFALLBACK01'`)
      .first<{ status: string }>()
    expect(msg?.status).toBe('bounced')
  })
})
