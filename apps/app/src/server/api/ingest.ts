import { DEFAULT_WORKSPACE } from '@mailysend/core'
import {
  isSnsUrl,
  type SesNotification,
  type SnsMessage,
  verifySnsMessage,
} from '@mailysend/events'
import { tenancyFor } from '../context.ts'
import { getEnv } from '../env.ts'
import { createRouter } from './base.ts'

/**
 * `POST /v1/ingest/ses` — where Amazon SNS delivers SES bounces, complaints and
 * delivery events.
 *
 * Until this existed the consumer for SES events (`consumers/events.ts`) and the
 * normalizer (`packages/events/src/ingest/ses.ts`) were complete and nothing
 * ever fed them: SES reported a bounce to an SNS topic with no subscriber, the
 * address was never suppressed, and the next send went to it again. A sender
 * that keeps mailing bounced addresses is how an SES account gets paused.
 *
 * Unauthenticated by session, necessarily — SNS cannot hold one — so the message
 * authenticates itself, in this order, cheapest first:
 *
 *   1. The `TopicArn` must be one a workspace configured (provider setting
 *      `sns_topic_arn`, or `SES_SNS_TOPIC_ARN` for the default workspace). That
 *      also decides which workspace the event belongs to, so there is no
 *      sender-supplied workspace id to forge. Checked before anything is
 *      fetched, so a stranger's POST costs one query, not a certificate fetch.
 *   2. The signature must verify against an Amazon SNS certificate
 *      (`verifySnsMessage`). `TopicArn` is part of the signed string, so step 1
 *      cannot be satisfied by an unsigned claim.
 *
 * Then the message is put on the events queue and the request returns. Nothing
 * here touches the database beyond the topic lookup; the consumer does the work.
 */
export const ingest = createRouter()

/** SNS caps a published message at 256 KB; anything larger is not from SNS. */
const MAX_BODY_BYTES = 262_144

const deny = (status: number, code: string, message: string): Response =>
  Response.json({ statusCode: status, name: code, code, message }, { status })

/** Topic ARN → workspace, from every enabled SES transport config plus the environment. */
export async function allowedTopics(env: ReturnType<typeof getEnv>): Promise<Map<string, string>> {
  const topics = new Map<string, string>()
  const add = (raw: unknown, workspaceId: string) => {
    if (typeof raw !== 'string') return
    for (const arn of raw.split(/[\s,]+/)) {
      if (arn.startsWith('arn:')) topics.set(arn, workspaceId)
    }
  }

  const { results } = await tenancyFor(env)
    .db('')
    .prepare(
      `SELECT workspace_id, config FROM provider_configs WHERE provider = 'ses' AND enabled = 1`,
    )
    .all<{ workspace_id: string; config: string | null }>()
  for (const row of results) {
    if (!row.config) continue
    try {
      add((JSON.parse(row.config) as Record<string, unknown>).sns_topic_arn, row.workspace_id)
    } catch {
      // A config blob that does not parse cannot allow a topic.
    }
  }

  // The environment fallback belongs to the default workspace, and does not
  // override a topic a workspace claimed explicitly.
  if (env.SES_SNS_TOPIC_ARN) {
    const fromEnv = new Map<string, string>()
    for (const arn of env.SES_SNS_TOPIC_ARN.split(/[\s,]+/)) {
      if (arn.startsWith('arn:')) fromEnv.set(arn, DEFAULT_WORKSPACE)
    }
    for (const [arn, workspace] of fromEnv) if (!topics.has(arn)) topics.set(arn, workspace)
  }
  return topics
}

const REQUIRED = [
  'Type',
  'MessageId',
  'TopicArn',
  'Message',
  'Timestamp',
  'Signature',
  'SignatureVersion',
  'SigningCertURL',
] as const

ingest.post('/ses', async (c) => {
  const env = getEnv()

  const declared = Number(c.req.header('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) return deny(413, 'payload_too_large', 'Message is too large.')
  const raw = await c.req.raw.text()
  if (raw.length > MAX_BODY_BYTES) return deny(413, 'payload_too_large', 'Message is too large.')

  // SNS posts JSON with a `text/plain` content type, so the header says nothing.
  let message: SnsMessage
  try {
    message = JSON.parse(raw) as SnsMessage
  } catch {
    return deny(400, 'invalid_json', 'The body is not JSON.')
  }
  for (const field of REQUIRED) {
    if (typeof message?.[field] !== 'string') {
      return deny(400, 'invalid_message', `Missing or non-string field \`${field}\`.`)
    }
  }

  const topics = await allowedTopics(env)
  const workspaceId = topics.get(message.TopicArn)
  if (!workspaceId) {
    return deny(
      403,
      'topic_not_allowed',
      topics.size === 0
        ? 'No SES transport has an SNS topic ARN configured, so every message is refused. ' +
            'Set `sns_topic_arn` on the SES provider, or SES_SNS_TOPIC_ARN in the environment.'
        : 'This topic is not configured for any workspace on this instance.',
    )
  }

  const verified = await verifySnsMessage(message)
  if (!verified.ok) {
    // A certificate we could not fetch is our side or AWS's, and SNS retries a
    // 5xx; a signature that does not match is permanent and must not be retried.
    return deny(
      verified.reason === 'cert_unavailable' ? 503 : 403,
      `sns_${verified.reason}`,
      verified.detail,
    )
  }

  switch (message.Type) {
    case 'SubscriptionConfirmation': {
      // The topic is ours and the signature is Amazon's, so confirming is what
      // the operator asked for by pointing the subscription here. The URL is
      // still held to the SNS host rule: a signed message is not a licence to
      // make this server fetch an arbitrary address.
      if (typeof message.SubscribeURL !== 'string' || !isSnsUrl(message.SubscribeURL)) {
        return deny(400, 'invalid_message', 'SubscribeURL is not an Amazon SNS URL.')
      }
      try {
        const response = await fetch(message.SubscribeURL, {
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
        })
        if (!response.ok) {
          return deny(
            502,
            'confirmation_failed',
            `SNS answered ${response.status} to the confirmation.`,
          )
        }
      } catch {
        return deny(502, 'confirmation_failed', 'Could not reach SNS to confirm the subscription.')
      }
      return Response.json({ object: 'ingest', status: 'subscription_confirmed' })
    }

    case 'UnsubscribeConfirmation':
      return Response.json({ object: 'ingest', status: 'ignored' })

    case 'Notification': {
      let notification: SesNotification
      try {
        notification = JSON.parse(message.Message) as SesNotification
      } catch {
        return deny(400, 'invalid_message', '`Message` is not JSON.')
      }
      // SES also publishes housekeeping notices to the same topic (for example
      // `AmazonSnsSubscriptionSucceeded`) that describe no email. They are
      // acknowledged, not errors: a 4xx makes SNS retry something that will
      // never change.
      if (typeof notification?.mail?.messageId !== 'string') {
        return Response.json({ object: 'ingest', status: 'ignored' })
      }
      await env.EVENTS_QUEUE.send({
        source: 'ses',
        workspace_id: workspaceId,
        payload: notification,
      })
      return Response.json({ object: 'ingest', status: 'queued' })
    }

    default:
      return deny(400, 'invalid_message', `Unknown message type \`${message.Type}\`.`)
  }
})
