import { Actor } from './base.ts'

/**
 * The webhook retry tail.
 *
 * Queues handle the first few minutes of retries well. What they handle badly
 * is the long tail — an endpoint that is down for six hours should not occupy a
 * queue slot with a six-hour visibility delay, and the retry schedule needs to
 * be inspectable from the dashboard.
 *
 * So: the queue owns 10s → 1h, and anything still failing after that is handed
 * to this actor, which walks 3h → 6h → 12h → 24h on alarms and then gives up.
 * An endpoint failing 20 times consecutively is disabled outright, because a
 * permanently broken endpoint is a retry amplifier that costs everyone.
 */

const TAIL_SCHEDULE_MS = [3 * 3600_000, 6 * 3600_000, 12 * 3600_000, 24 * 3600_000]
const DISABLE_AFTER_CONSECUTIVE_FAILURES = 20

/**
 * A delivery parked for the tail. The fields are the webhook queue's own job
 * (`WebhookJob` in the app), so that handing it back on an alarm is a plain
 * `send` and nothing has to be reconstructed. `attempt` counts tail rounds
 * already used: it is what walks the schedule and what ends in "abandoned".
 */
export interface PendingDelivery {
  workspace_id: string
  endpoint_id: string
  event_id: string
  type: string
  created_at: string
  data: Record<string, unknown>
  delivery_id: string
  attempt: number
  nextAt: number
}

/** How soon to try again when the queue would not take a due delivery. */
const SEND_RETRY_MS = 60_000

export class WebhookEndpointActor extends Actor {
  async enqueueTail(delivery: Omit<PendingDelivery, 'nextAt'>): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const stage = Math.max(0, delivery.attempt - 1)
      if (stage >= TAIL_SCHEDULE_MS.length) {
        await this.#recordAbandoned(delivery)
        return
      }
      const nextAt = Date.now() + TAIL_SCHEDULE_MS[stage]!
      await this.storage.put(`pending:${delivery.delivery_id}`, { ...delivery, nextAt })
      const existing = await this.storage.getAlarm()
      if (existing === null || nextAt < existing) await this.storage.setAlarm(nextAt)
    })
  }

  async recordResult(ok: boolean): Promise<{ consecutiveFailures: number; disabled: boolean }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (ok) {
        await this.storage.put('consecutiveFailures', 0)
        return { consecutiveFailures: 0, disabled: false }
      }
      const failures = (await this.read<number>('consecutiveFailures', 0)) + 1
      await this.storage.put('consecutiveFailures', failures)
      const disabled = failures >= DISABLE_AFTER_CONSECUTIVE_FAILURES
      if (disabled) await this.storage.put('disabledAt', Date.now())
      return { consecutiveFailures: failures, disabled }
    })
  }

  async health(): Promise<{
    consecutiveFailures: number
    disabledAt: number | null
    pending: number
  }> {
    const pending = await this.storage.list({ prefix: 'pending:' })
    return {
      consecutiveFailures: await this.read('consecutiveFailures', 0),
      disabledAt: await this.read<number | null>('disabledAt', null),
      pending: pending.size,
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now()
    const pending = await this.storage.list<PendingDelivery>({ prefix: 'pending:' })
    let nextAlarm: number | null = null

    for (const [key, delivery] of pending) {
      if (delivery.nextAt > now) {
        nextAlarm = nextAlarm === null ? delivery.nextAt : Math.min(nextAlarm, delivery.nextAt)
        continue
      }
      // Hand it back to the normal queue rather than sending from inside the
      // alarm: the queue consumer already owns signing, timeouts and attempt
      // recording, and duplicating that here would be a second implementation
      // to keep correct. WEBHOOKS_QUEUE is a real binding, which a hook
      // function on `env` could never be inside a Durable Object.
      //
      // The pending entry goes only after the send succeeded. If the queue is
      // down the delivery stays parked and the alarm re-arms; the worst case of
      // a crash between the two is a duplicate delivery, which carries the same
      // delivery id and event id and is safe to dedupe, where the other order
      // would lose it.
      try {
        const { nextAt: _nextAt, attempt, ...job } = delivery
        // `tail_attempt` is what the consumer reads to know this is a tail
        // retry: one try, then straight back here with the count carried on.
        await this.env.WEBHOOKS_QUEUE.send({ ...job, tail_attempt: attempt + 1 })
        await this.storage.delete(key)
      } catch (err) {
        console.error(`[webhook] re-enqueue of ${delivery.delivery_id} failed`, err)
        const retryAt = now + SEND_RETRY_MS
        nextAlarm = nextAlarm === null ? retryAt : Math.min(nextAlarm, retryAt)
      }
    }

    if (nextAlarm !== null) await this.storage.setAlarm(nextAlarm)
  }

  async #recordAbandoned(delivery: Omit<PendingDelivery, 'nextAt'>) {
    // Kept for the dashboard: "we gave up after 24 hours" is a materially
    // different answer from "it is still retrying", and support needs both.
    await this.storage.put(`abandoned:${delivery.delivery_id}`, {
      ...delivery,
      abandonedAt: Date.now(),
    })
  }
}
