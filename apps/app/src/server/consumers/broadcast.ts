import { doName, kvKey } from '@mailysend/core'
import type { PageJob } from '@mailysend/durable'
import type { QueueBatch } from '@mailysend/platform'
import { assignVariant, isHeldOut, loadVariantContent } from '../broadcast-ab.ts'
import { loadBroadcastContent } from '../broadcast-content.ts'
import { buildContext, tenancyFor } from '../context.ts'
import type { Env } from '../env.ts'
import { acceptEmail } from '../send/accept.ts'

/**
 * A broadcast page worker.
 *
 * The coordinator actor never enumerates recipients — it hands out contiguous
 * id ranges and each page worker walks its own with a keyset query. That is
 * what keeps the coordinator's write rate flat (~6/s) whether the audience is
 * a thousand contacts or half a million.
 */

/**
 * Placeholders the send consumer resolves per message (`injectUnsubscribe`).
 * Rendering substitutes them with themselves, so Handlebars leaves them in the
 * body, and contact data can never shadow them.
 */
const PASSTHROUGH = {
  unsubscribe_url: '{{unsubscribe_url}}',
  unsubscribe: '{{unsubscribe}}',
} as const

/**
 * The merge-field contract for a broadcast, same as a template's: `first_name`,
 * `last_name`, `email` and the contact's custom `data` fields at the top level,
 * plus the same under `contact.` (the spelling the jsx-ast engine documents).
 * A missing value is simply absent, which renders as empty.
 */
function mergeData(contact: {
  email: string
  first_name: string | null
  last_name: string | null
  data: string | null
}): Record<string, unknown> {
  let custom: Record<string, unknown> = {}
  try {
    const parsed: unknown = contact.data ? JSON.parse(contact.data) : null
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      custom = parsed as Record<string, unknown>
  } catch {
    // A corrupt data blob costs that contact its custom fields, not its mail.
  }
  const fields = {
    ...custom,
    email: contact.email,
    first_name: contact.first_name ?? '',
    last_name: contact.last_name ?? '',
  }
  return { ...fields, contact: fields, ...PASSTHROUGH }
}

/** Bounded so one page fits comfortably inside a Worker invocation. */
const PAGE_SIZE = 200

export async function consumeBroadcastPages(batch: QueueBatch<PageJob>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const job = message.body
    try {
      const paused = await env.CACHE.get(kvKey.broadcastFlag(job.workspaceId, job.broadcastId))
      if (paused === 'paused') {
        // Park rather than drop: the cursor has not advanced, so resuming
        // re-dispatches this exact page. Nothing is lost and nothing repeats.
        message.retry({ delaySeconds: 15 })
        continue
      }
      if (paused === 'canceled') {
        message.ack()
        continue
      }

      const sent = await sendPage(job, env)
      const coordinator = env.BROADCAST.get(doName('Broadcast', job.workspaceId, job.broadcastId))
      await coordinator.advance(
        job.rangeIndex,
        sent.cursor,
        sent.count,
        sent.exhausted,
        Boolean(job.holdoutVariant),
      )
      message.ack()
    } catch (err) {
      console.error('[broadcast] page failed', err)
      if (message.attempts < 5) message.retry({ delaySeconds: 30 })
      else message.ack()
    }
  }
}

async function sendPage(
  job: PageJob,
  env: Env,
): Promise<{ cursor: string; count: number; exhausted: boolean }> {
  const sql = tenancyFor(env).db(job.workspaceId)
  const ctx = await buildContext(
    env,
    { workspaceId: job.workspaceId, environment: 'live', scopes: ['*'] },
    () => {},
  )

  const broadcast = await sql
    .prepare(
      `SELECT audience_id, segment_id, from_address, subject, reply_to, template_id,
              holdout_percent
         FROM broadcasts WHERE workspace_id = ? AND id = ?`,
    )
    .bind(job.workspaceId, job.broadcastId)
    .first<{
      audience_id: string | null
      segment_id: string | null
      from_address: string | null
      subject: string | null
      reply_to: string | null
      template_id: string | null
      holdout_percent: number
    }>()
  if (!broadcast) throw new Error(`broadcast ${job.broadcastId} no longer exists`)

  // The second pass of an A/B test walks the same ranges, but only over the
  // contacts held back the first time. Who is in that set was settled then, so
  // the segment is not consulted again.
  const holdout = Boolean(job.holdoutVariant)
  const segmentId = holdout ? null : broadcast.segment_id

  const { results: contacts } = await sql
    .prepare(
      `SELECT c.id, c.email, c.first_name, c.last_name, c.data
         FROM contacts c
         ${segmentId ? 'JOIN segment_members sm ON sm.contact_id = c.id AND sm.segment_id = ?' : ''}
         ${
           holdout
             ? `JOIN broadcast_sends h ON h.workspace_id = c.workspace_id AND h.contact_id = c.id
                  AND h.broadcast_id = ? AND h.holdout = 1`
             : ''
}
        WHERE c.workspace_id = ? AND c.audience_id = ?
          AND c.id > ? AND c.id <= ?
          AND c.unsubscribed = 0
        ORDER BY c.id ASC LIMIT ?`,
    )
    .bind(
      ...(segmentId ? [segmentId] : []),
      ...(holdout ? [job.broadcastId] : []),
      job.workspaceId,
      broadcast.audience_id,
      job.after,
      job.until,
      Math.min(job.limit, PAGE_SIZE),
    )
    .all<{
      id: string
      email: string
      first_name: string | null
      last_name: string | null
      data: string | null
    }>()

  if (contacts.length === 0) return { cursor: job.until, count: 0, exhausted: true }

  // Read once per page rather than once per contact: a broadcast body is
  // routinely hundreds of kilobytes. Nothing to send is an error, never a blank
  // message.
  const variants = await loadVariantContent(sql, job.workspaceId, job.broadcastId)
  const content = await loadBroadcastContent(
    sql,
    env.BUCKET,
    job.workspaceId,
    { id: job.broadcastId, template_id: broadcast.template_id },
    variants,
  )
  if (!content) throw new Error(`broadcast ${job.broadcastId} has no content to send`)
  // The sender lives on the broadcast row, not in the stored body: the body is
  // written from the content fields only, and editing `from` afterwards updates
  // the row alone. Reading it here keeps the two from drifting apart.
  if (!broadcast.from_address) throw new Error(`broadcast ${job.broadcastId} has no from address`)
  const replyTo = broadcast.reply_to ? (JSON.parse(broadcast.reply_to) as string[]) : null

  let count = 0
  for (const contact of contacts) {
    const held =
      !holdout &&
      variants.length > 0 &&
      isHeldOut(contact.id, job.broadcastId, broadcast.holdout_percent)
    const variant = holdout
      ? (variants.find((candidate) => candidate.key === job.holdoutVariant) ?? null)
      : held
        ? null
        : assignVariant(contact.id, job.broadcastId, variants)

    // `broadcast_sends` is the duplicate guard. Claiming the row *before*
    // accepting the send means a re-enumerated range cannot send twice, and a
    // crash between the two leaves an unsent claim that the reconciler finds —
    // which is the safe direction to fail. A held-back contact already has a
    // row, so its claim is the one update that clears the flag.
    const claim = holdout
      ? await sql
          .prepare(
            `UPDATE broadcast_sends SET holdout = 0, variant = ?
              WHERE workspace_id = ? AND broadcast_id = ? AND contact_id = ? AND holdout = 1`,
          )
          .bind(job.holdoutVariant, job.workspaceId, job.broadcastId, contact.id)
          .run()
      : await sql
          .prepare(
            `INSERT INTO broadcast_sends
               (workspace_id, broadcast_id, contact_id, variant, holdout, created_at)
             VALUES (?,?,?,?,?,?)
             ON CONFLICT (workspace_id, broadcast_id, contact_id) DO NOTHING`,
          )
          .bind(
            job.workspaceId,
            job.broadcastId,
            contact.id,
            held ? null : (variant?.key ?? 'default'),
            held ? 1 : 0,
            new Date().toISOString(),
          )
          .run()
    if (claim.meta.changes === 0 || held) continue

    try {
      const { subject, html, text } = await content.render(
        broadcast.subject,
        mergeData(contact),
        variant ?? undefined,
      )
      if (!html?.trim() && !text?.trim()) throw new Error('the message rendered empty')
      const accepted = await acceptEmail(
        ctx,
        {
          from: broadcast.from_address,
          to: [contact.email],
          subject,
          ...(html ? { html } : {}),
          ...(text ? { text } : {}),
          ...(replyTo?.length ? { reply_to: replyTo } : {}),
        } as never,
        { broadcastId: job.broadcastId, contactId: contact.id },
      )
      await sql
        .prepare(
          `UPDATE broadcast_sends SET message_id = ?
            WHERE workspace_id = ? AND broadcast_id = ? AND contact_id = ?`,
        )
        .bind(accepted.id, job.workspaceId, job.broadcastId, contact.id)
        .run()
      count++
    } catch (err) {
      // The claim row stays, with `message_id` still null. That is the
      // reconciler's signal — a claimed-but-unsent recipient — and it is the
      // safe direction to fail: nobody gets the message twice, and the ones
      // who got nothing are enumerable.
      console.error(`[broadcast] ${job.broadcastId} → ${contact.id}`, err)
    }
  }

  const counter = env.BROADCAST_COUNTER.get(
    doName('BroadcastCounter', job.workspaceId, job.broadcastId, job.rangeIndex % 16),
  )
  await counter.increment({ sent: count })

  return {
    cursor: contacts.at(-1)!.id,
    count,
    exhausted: contacts.length < Math.min(job.limit, PAGE_SIZE),
  }
}
