import { type DEFAULT_WORKSPACE, doName, kvKey } from '@mailysend/core'
import type { Kv, Sql } from '@mailysend/platform'
import type { Env } from './env.ts'

/**
 * Turning an accepted broadcast into one that is sending.
 *
 * Two callers need exactly the same thing: `POST /v1/broadcasts/:id/send` for a
 * broadcast sent now, and the minute tick for a scheduled one that has come
 * due. They share this so that "start" cannot mean one thing in the handler and
 * another in the cron — the scheduled path used to be the missing half.
 */

const DEFAULT_THROTTLE_PER_MINUTE = 1_000

/** What starting needs, without a request: the cron has no `Ctx` to hand over. */
export interface StartScope {
  env: Env
  sql: Sql
  cache: Kv
  workspaceId: typeof DEFAULT_WORKSPACE | string
}

export interface StartableBroadcast {
  id: string
  status: string
  audience_id: string | null
  segment_id: string | null
  throttle_per_minute: number | null
}

export interface RecipientRange {
  total: number
  minId: string
  maxId: string
}

/**
 * One indexed query, three numbers.
 *
 * The segment case reads `segment_members` rather than re-evaluating the
 * expression: membership is maintained continuously, and re-running the
 * predicate here would make accepting a send O(audience).
 */
export async function resolveRecipients(
  scope: Pick<StartScope, 'sql' | 'workspaceId'>,
  row: Pick<StartableBroadcast, 'audience_id' | 'segment_id'>,
): Promise<RecipientRange> {
  const scoped = row.segment_id
    ? `SELECT COUNT(*) AS total, MIN(c.id) AS min_id, MAX(c.id) AS max_id
         FROM segment_members m JOIN contacts c ON c.id = m.contact_id AND c.workspace_id = m.workspace_id
        WHERE m.workspace_id = ? AND m.segment_id = ? AND c.unsubscribed = 0`
    : `SELECT COUNT(*) AS total, MIN(id) AS min_id, MAX(id) AS max_id
         FROM contacts WHERE workspace_id = ? AND audience_id = ? AND unsubscribed = 0`

  const found = await scope.sql
    .prepare(scoped)
    .bind(scope.workspaceId, row.segment_id ?? row.audience_id)
    .first<{ total: number; min_id: string | null; max_id: string | null }>()

  return {
    total: Number(found?.total ?? 0),
    minId: found?.min_id ?? '',
    maxId: found?.max_id ?? '',
  }
}

export type StartResult =
  /** This caller moved the row to `sending` and prepared the coordinator. */
  | 'started'
  /** Someone else got there first, or the row was cancelled; nothing was done. */
  | 'lost'
  /** Nobody is left to send to; the row was cancelled instead of started. */
  | 'empty'

/**
 * Claims the broadcast and hands it to its coordinator.
 *
 * The claim is the whole of the exactly-once guarantee: `UPDATE ... WHERE
 * status IN (...)` changes the row for one caller and matches nothing for every
 * other, so two overlapping ticks (or a tick racing the send endpoint) cannot
 * both prepare the coordinator, and preparing twice would restart the ranges
 * and send the first pages again. A cancel that landed first is the same
 * miss — it left `canceled`, which is not in `from`.
 *
 * `range` is passed by a caller that has already resolved the audience; the
 * cron does not, because the audience may have changed since it was scheduled.
 */
export async function startBroadcast(
  scope: StartScope,
  row: StartableBroadcast,
  from: readonly string[],
  range?: RecipientRange,
): Promise<StartResult> {
  const found = range ?? (await resolveRecipients(scope, row))
  const allowed = from.map(() => '?').join(', ')
  const now = new Date().toISOString()

  if (found.total === 0) {
    // Scheduled for a list that has since emptied. Leaving it `scheduled` would
    // have the tick re-resolve it every minute for ever, and starting it would
    // park a coordinator on nothing, so it ends here — as `canceled`, the one
    // terminal state that says "this will not send" without claiming it did.
    const closed = await scope.sql
      .prepare(
        `UPDATE broadcasts SET status = 'canceled', updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status IN (${allowed})`,
      )
      .bind(now, row.id, scope.workspaceId, ...from)
      .run()
    return (closed.meta?.changes ?? 0) === 1 ? 'empty' : 'lost'
  }

  const claimed = await scope.sql
    .prepare(
      `UPDATE broadcasts SET status = 'sending', started_at = ?, total_recipients = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status IN (${allowed})`,
    )
    .bind(now, found.total, now, row.id, scope.workspaceId, ...from)
    .run()
  if ((claimed.meta?.changes ?? 0) !== 1) return 'lost'

  try {
    await scope.env.BROADCAST.get(doName('Broadcast', scope.workspaceId, row.id)).prepare({
      broadcastId: row.id,
      workspaceId: scope.workspaceId,
      throttlePerMinute: row.throttle_per_minute ?? DEFAULT_THROTTLE_PER_MINUTE,
      totalRecipients: found.total,
      minId: found.minId,
      maxId: found.maxId,
    })
  } catch (err) {
    // The row says `sending` and no coordinator exists, which nothing would
    // ever repair. Put it back where it was so the next tick can try again.
    await scope.sql
      .prepare(
        `UPDATE broadcasts SET status = ?, started_at = NULL, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status = 'sending'`,
      )
      .bind(row.status, new Date().toISOString(), row.id, scope.workspaceId)
      .run()
    throw err
  }
  await scope.cache.delete(kvKey.broadcastFlag(scope.workspaceId, row.id))
  return 'started'
}
