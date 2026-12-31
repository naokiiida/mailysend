import { doName, stableHash } from '@mailysend/core'
import type { Sql } from '@mailysend/platform'
import type { Env } from './env.ts'

/**
 * The A/B test, shared by its three halves: the page worker assigns variants and
 * holds contacts back, the API reports, and the minute tick picks a winner and
 * sends it to the holdout.
 */

/**
 * How long the test cohort has to open and click before a winner is picked,
 * counted from the last test page. Shorter favours whoever reads mail first;
 * longer makes the rest of the list wait.
 */
export const AB_EVALUATION_MS = 4 * 60 * 60 * 1000

/**
 * Two-proportion z-test at p < 0.10 (two-sided, |z| > 1.645).
 *
 * 0.10 rather than the customary 0.05 because the two errors do not cost the
 * same here: calling a winner that was really a tie sends the runner-up subject
 * line to nobody, while failing to call a real winner sends the worse one to
 * everyone in the remaining audience. The looser threshold is deliberate, and
 * anything short of it is reported as inconclusive rather than rounded up into
 * a decision the data does not support.
 */
const Z_THRESHOLD = 1.645

/**
 * Which variant a contact gets.
 *
 * Deterministic on `contact_id + broadcast_id` so that a retried page, a resumed
 * range or a re-render assigns the same person the same variant — an assignment
 * drawn at random would let one contact receive both arms and would make the
 * z-test below a test of nothing.
 */
export function assignVariant<T extends { key: string; weight: number }>(
  contactId: string,
  broadcastId: string,
  variants: T[],
): T | null {
  if (variants.length === 0) return null
  const total = variants.reduce((sum, variant) => sum + variant.weight, 0)
  let point = stableHash(`${contactId}${broadcastId}`) % Math.max(1, total)
  for (const variant of variants) {
    point -= variant.weight
    if (point < 0) return variant
  }
  return variants.at(-1) ?? null
}

function zScore(
  successesA: number,
  trialsA: number,
  successesB: number,
  trialsB: number,
): number | null {
  if (trialsA < 1 || trialsB < 1) return null
  const pA = successesA / trialsA
  const pB = successesB / trialsB
  const pooled = (successesA + successesB) / (trialsA + trialsB)
  const variance = pooled * (1 - pooled) * (1 / trialsA + 1 / trialsB)
  if (variance <= 0) return null
  return (pA - pB) / Math.sqrt(variance)
}

export interface VariantStats {
  key: string
  stats: { sent: number; opened: number; clicked: number }
}

/** Best rate first. A tie keeps the order given, which is by variant key. */
function rankVariants(variants: VariantStats[], metric: 'opens' | 'clicks'): VariantStats[] {
  const field = metric === 'clicks' ? 'clicked' : 'opened'
  return [...variants].sort(
    (a, b) =>
      b.stats[field] / Math.max(1, b.stats.sent) - a.stats[field] / Math.max(1, a.stats.sent),
  )
}

export function decideWinner(variants: VariantStats[], metric: 'opens' | 'clicks') {
  const field = metric === 'clicks' ? 'clicked' : 'opened'
  const ranked = rankVariants(variants, metric)
  const [best, runnerUp] = ranked
  if (!best || !runnerUp)
    return { metric, winner: null, inconclusive: true, reason: 'ab_inconclusive' }

  const z = zScore(best.stats[field], best.stats.sent, runnerUp.stats[field], runnerUp.stats.sent)
  if (z === null || Math.abs(z) < Z_THRESHOLD) {
    return {
      metric,
      winner: null,
      z: z ?? null,
      inconclusive: true,
      reason: 'ab_inconclusive',
      message: 'The difference between the leading variants is not distinguishable from noise yet.',
    }
  }
  return { metric, winner: best.key, z, inconclusive: false }
}

/**
 * Whether a contact is kept back for the winner. Deterministic for the same
 * reason as the variant, and hashed separately so that being held back says
 * nothing about which variant a contact would have had.
 */
export const isHeldOut = (contactId: string, broadcastId: string, percent: number): boolean =>
  stableHash(`holdout:${broadcastId}:${contactId}`) % 100 < percent

export interface VariantContent {
  key: string
  weight: number
  subject: string | null
  html: string | null
  text: string | null
}

export async function loadVariantContent(
  sql: Sql,
  workspaceId: string,
  broadcastId: string,
): Promise<VariantContent[]> {
  const { results } = await sql
    .prepare(
      `SELECT key, weight, subject, html, text FROM broadcast_variants
        WHERE workspace_id = ? AND broadcast_id = ? ORDER BY key`,
    )
    .bind(workspaceId, broadcastId)
    .all<VariantContent>()
  return results
}

/**
 * Called by the minute tick. A broadcast is waiting here when it is still
 * `sending`, has contacts held back, and its coordinator finished the test
 * pages at least `AB_EVALUATION_MS` ago.
 *
 * When the difference is inside the noise, `winner_variant` stays null and
 * `winner_inconclusive` says why. The holdout still has to be sent something,
 * and gets the variant that is ahead.
 */
export async function promoteDueWinners(env: Env, sql: Sql, workspaceId: string): Promise<void> {
  const waiting = await sql
    .prepare(
      `SELECT b.id, b.winner_metric FROM broadcasts b
        WHERE b.workspace_id = ? AND b.status = 'sending'
          AND EXISTS (SELECT 1 FROM broadcast_sends s
                       WHERE s.workspace_id = b.workspace_id AND s.broadcast_id = b.id
                         AND s.holdout = 1)`,
    )
    .bind(workspaceId)
    .all<{ id: string; winner_metric: 'opens' | 'clicks' | null }>()

  for (const row of waiting.results ?? []) {
    try {
      const coordinator = env.BROADCAST.get(doName('Broadcast', workspaceId, row.id))
      const { state } = (await coordinator.status()) as {
        state: { status: string; testCompletedAt?: number; holdoutVariant?: string } | null
      }
      if (state?.status !== 'complete' || state.holdoutVariant || !state.testCompletedAt) continue
      if (Date.now() - state.testCompletedAt < AB_EVALUATION_MS) continue

      const counts = await readCounters(sql, workspaceId, row.id)
      const stats = (await loadVariantContent(sql, workspaceId, row.id)).map((variant) => ({
        key: variant.key,
        stats: {
          sent: counts[counterKey(variant.key, 'sent')] ?? 0,
          opened: counts[counterKey(variant.key, 'opened')] ?? 0,
          clicked: counts[counterKey(variant.key, 'clicked')] ?? 0,
        },
      }))
      const metric = row.winner_metric ?? 'opens'
      const decision = decideWinner(stats, metric)
      const chosen = decision.winner ?? rankVariants(stats, metric)[0]?.key
      if (!chosen) continue

      await sql
        .prepare(
          `UPDATE broadcasts SET winner_variant = ?, winner_inconclusive = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ?`,
        )
        .bind(
          decision.winner,
          decision.inconclusive ? 1 : 0,
          new Date().toISOString(),
          row.id,
          workspaceId,
        )
        .run()
      await coordinator.promote(chosen)
    } catch (err) {
      console.error(`[ab] could not promote a winner for ${row.id}`, err)
    }
  }
}

/**
 * Counter keys.
 *
 * Totals are stored unprefixed and per-variant counts under `v:<key>:`, so a
 * broadcast without variants writes and reads exactly the keys it needs and the
 * A/B case costs one extra key per metric rather than a second actor.
 */
export const counterKey = (variant: string | null, metric: string): string =>
  variant ? `v:${variant}:${metric}` : metric

export const METRICS = [
  'sent',
  'delivered',
  'opened',
  'clicked',
  'bounced',
  'complained',
  'unsubscribed',
  'apple_opened',
] as const

/**
 * The stats, counted from the broadcast's messages: one per recipient message.
 *
 * These used to come from the BroadcastCounter shards, but only the dispatch
 * consumer ever wrote to them, and only `sent`: no delivery notification, open,
 * click, bounce, complaint or unsubscribe reached a counter, so every number
 * past `sent` read zero, and so did every per-variant number. The message rows
 * already hold each outcome (the status ladder, delivered_at, the human
 * open/click counts), so counting them is exact, idempotent under redelivered
 * events, and unique per recipient, which is what a broadcast's open rate means.
 *
 * - sent: handed to the provider (rank >= sent), and not failed or canceled.
 * - delivered: a delivery was recorded, or a later outcome proves one; the
 *   ladder drops a `delivered` that lands after `opened`, leaving delivered_at
 *   null on a message that was plainly delivered.
 * - opened: a human open, or a human click (a click proves the open even when
 *   the pixel was blocked or only an Apple Mail fetch was seen).
 * - unsubscribed: an `unsubscribed` event row for the message.
 * - apple_opened: no human open or click, but an open classified `mpp` (Apple
 *   Mail's bare `Mozilla/5.0`), which may be a background load or a person.
 *   Read from message_events, so it stays 0 when EVENT_DETAIL is off.
 */
export async function readCounters(
  sql: Sql,
  workspaceId: string,
  broadcastId: string,
): Promise<Record<string, number>> {
  const { results } = await sql
    .prepare(
      `SELECT s.variant AS variant,
              SUM(CASE WHEN m.state_rank >= 30 AND m.status NOT IN ('failed', 'canceled') THEN 1 ELSE 0 END) AS sent,
              SUM(CASE WHEN m.delivered_at IS NOT NULL OR m.status IN ('opened', 'clicked', 'complained') THEN 1 ELSE 0 END) AS delivered,
              SUM(CASE WHEN m.open_count > 0 OR m.click_count > 0 THEN 1 ELSE 0 END) AS opened,
              SUM(CASE WHEN m.click_count > 0 THEN 1 ELSE 0 END) AS clicked,
              SUM(CASE WHEN m.status = 'bounced' THEN 1 ELSE 0 END) AS bounced,
              SUM(CASE WHEN m.status = 'complained' THEN 1 ELSE 0 END) AS complained,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM message_events e
                                     WHERE e.workspace_id = m.workspace_id AND e.message_id = m.id
                                       AND e.type = 'unsubscribed') THEN 1 ELSE 0 END) AS unsubscribed,
              SUM(CASE WHEN m.open_count = 0 AND m.click_count = 0
                        AND EXISTS (SELECT 1 FROM message_events e
                                     WHERE e.workspace_id = m.workspace_id AND e.message_id = m.id
                                       AND e.type = 'opened' AND e.audience_class = 'mpp')
                       THEN 1 ELSE 0 END) AS apple_opened
         FROM messages m
         LEFT JOIN broadcast_sends s
           ON s.workspace_id = m.workspace_id AND s.broadcast_id = m.broadcast_id AND s.message_id = m.id
        WHERE m.workspace_id = ? AND m.broadcast_id = ?
        GROUP BY s.variant`,
    )
    .bind(workspaceId, broadcastId)
    .all<Record<(typeof METRICS)[number], number | null> & { variant: string | null }>()

  const totals: Record<string, number> = {}
  for (const row of results) {
    for (const metric of METRICS) {
      const value = Number(row[metric] ?? 0)
      totals[metric] = (totals[metric] ?? 0) + value
      if (row.variant) totals[counterKey(row.variant, metric)] = value
    }
  }
  return totals
}
