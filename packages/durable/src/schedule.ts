import { Actor } from './base.ts'

/**
 * Scheduled-send shards.
 *
 * `scheduled_at` messages could be found with a cron sweep of the messages
 * table, and at low volume that is fine. It stops being fine when the table is
 * large: the sweep is an index scan every minute whether or not anything is due.
 *
 * These shards hold only the *due times*, keyed so that `list()` with an upper
 * bound returns exactly what is ready. Sharding spreads the alarm load, and a
 * message is assigned to a shard by hash of its id so the same message always
 * lands in the same one.
 */

export const SCHEDULE_SHARDS = 8

export interface ScheduledItem {
  emailId: string
  workspaceId: string
  dueAt: number
}

export class ScheduleShardActor extends Actor {
  async schedule(item: ScheduledItem): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      // Key is `due:<zero-padded ms>:<id>` so lexicographic order is time order
      // and `list({ end })` is a range query rather than a filter.
      await this.storage.put(`due:${String(item.dueAt).padStart(15, '0')}:${item.emailId}`, item)
      const existing = await this.storage.getAlarm()
      if (existing === null || item.dueAt < existing) await this.storage.setAlarm(item.dueAt)
    })
  }

  async cancel(emailId: string, dueAt: number): Promise<boolean> {
    return this.storage.delete(`due:${String(dueAt).padStart(15, '0')}:${emailId}`)
  }

  async reschedule(
    emailId: string,
    oldDueAt: number,
    newDueAt: number,
    workspaceId: string,
  ): Promise<void> {
    await this.cancel(emailId, oldDueAt)
    await this.schedule({ emailId, workspaceId, dueAt: newDueAt })
  }

  async alarm(): Promise<void> {
    const now = Date.now()
    const due = await this.storage.list<ScheduledItem>({
      prefix: 'due:',
      end: `due:${String(now).padStart(15, '0')}~`,
      limit: 500,
    })

    // Entries are deleted one at a time, after that message has been released,
    // so a failure leaves the rest (and the failed one) for the next alarm.
    let failed = false
    for (const [key, item] of due) {
      try {
        await this.release(item, now)
        await this.storage.delete(key)
      } catch (err) {
        failed = true
        console.warn(`[schedule] could not release ${item.emailId}, will retry`, err)
      }
    }

    // Re-arm on the next item rather than on a fixed interval: an empty shard
    // should cost nothing at all.
    const next = await this.storage.list<ScheduledItem>({ prefix: 'due:', limit: 1 })
    const first = [...next.values()][0]
    if (first) await this.storage.setAlarm(Math.max(first.dueAt, now + (failed ? 5000 : 1000)))
    // 500 items is the page size, so a full page means more work is ready now.
    else if (due.size === 500) await this.storage.setAlarm(now + 1000)
  }

  /**
   * Hand one due message to the send queue.
   *
   * Written against real bindings only (`DB`, `BUCKET`, `SEND_QUEUE`): a hook
   * function cannot exist in a Durable Object's env. It throws on any failure
   * the next alarm could fix, and returns quietly for a message that should not
   * be sent at all, so the caller deletes the entry in both cases and only
   * in those.
   *
   * Safe to run twice for one message: the row is checked first, and the send
   * consumer takes a conditional lease, so a duplicate queue message (enqueued,
   * then the status write failed, then retried) is acknowledged without a send.
   */
  private async release(item: ScheduledItem, now: number): Promise<void> {
    const { emailId, workspaceId } = item
    const row = (await this.env.DB.prepare(
      `SELECT status, scheduled_at FROM messages WHERE id = ? AND workspace_id = ?`,
    )
      .bind(emailId, workspaceId)
      .first()) as { status: string; scheduled_at: string | null } | null

    // Canceled, already released, or gone: nothing to send. A row now scheduled
    // for later was rescheduled, and its new entry lives under another key.
    if (row?.status !== 'scheduled') return
    if (row.scheduled_at && Date.parse(row.scheduled_at) > now) return

    const spooled = await this.env.BUCKET.get(`sched/${workspaceId}/${emailId}.json`)
    if (!spooled) {
      // Nothing will ever make this appear. Say so on the row instead of
      // leaving it "scheduled" forever.
      await this.env.DB.prepare(
        `UPDATE messages SET status = 'failed', state_rank = 96, error_message = ?
           WHERE id = ? AND workspace_id = ? AND status = 'scheduled'`,
      )
        .bind(
          'the scheduled message could not be found to send. Send it again.',
          emailId,
          workspaceId,
        )
        .run()
      return
    }
    const job = JSON.parse(await spooled.text())

    // Enqueue first, then move the row: the other order would lose the email if
    // the enqueue failed after the row had left `scheduled`.
    await this.env.SEND_QUEUE.send(job)
    await this.env.DB.prepare(
      `UPDATE messages SET status = 'queued', state_rank = 10
         WHERE id = ? AND workspace_id = ? AND status = 'scheduled'`,
    )
      .bind(emailId, workspaceId)
      .run()
  }

  async pending(): Promise<number> {
    return (await this.storage.list({ prefix: 'due:' })).size
  }
}
