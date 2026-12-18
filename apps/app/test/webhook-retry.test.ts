import { doName, newId } from '@mailysend/core'
import { WebhookEndpointActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { consumeWebhooks, type WebhookJob } from '../src/server/consumers/webhooks.ts'
import { runWithEnv } from '../src/server/env.ts'
import { type Harness, harness } from './harness.ts'

/**
 * The long tail of webhook retries, from the last queue attempt to the next.
 *
 * Once the queue has used its six attempts the consumer hands the delivery to
 * `WebhookEndpointActor`, which parks it and wakes on an alarm. What the alarm
 * did with it was call a hook function nothing defines, so it deleted the
 * pending entry and nothing was ever sent again. This drives the real consumer
 * and the real actor, and only stands in for the endpoint (`fetch`) and the
 * queue (a capture list).
 */

const WS = 'ws_default'
const HOUR = 3600_000

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

interface Wired {
  h: Harness
  queued: WebhookJob[]
  endpointId: string
  actor: {
    alarm(): Promise<void>
    health(): Promise<{ pending: number }>
  }
  /** Rows the actor holds, by key prefix. */
  held(prefix: string): Promise<unknown[]>
}

async function wire(): Promise<Wired> {
  const h = await harness()
  const queued: WebhookJob[] = []
  h.env.WEBHOOKS_QUEUE = {
    send: async (body: WebhookJob) => void queued.push(body),
    sendBatch: async (messages: { body: WebhookJob }[]) =>
      void queued.push(...messages.map((m) => m.body)),
  } as never

  // The actor reads `WEBHOOKS_QUEUE` from its env exactly as a Durable Object
  // does, so the registry is handed the same env object the consumer gets.
  const registry = new NodeActorRegistry(h.sql.db, h.env)
  registry.register('WebhookEndpoint', WebhookEndpointActor)
  h.env.WEBHOOK_ENDPOINT = registry.namespace('WebhookEndpoint') as never

  const endpointId = newId('webhook')
  await h.sql
    .prepare(
      `INSERT INTO webhook_endpoints (id, workspace_id, url, events, secret, created_at)
       VALUES (?,?,?,?,?,?)`,
    )
    .bind(
      endpointId,
      WS,
      'https://hooks.example.com/in',
      '["*"]',
      'whsec_test',
      new Date().toISOString(),
    )
    .run()

  const actor = registry.namespace('WebhookEndpoint').get(doName('WebhookEndpoint', WS, endpointId))
  const held = async (prefix: string) => {
    const rows = h.sql.db
      .prepare('SELECT v FROM actor_storage WHERE actor = ? AND k LIKE ?')
      .all(`WebhookEndpoint:${doName('WebhookEndpoint', WS, endpointId)}`, `${prefix}%`) as {
      v: string
    }[]
    return rows.map((r) => JSON.parse(r.v))
  }
  return { h, queued, endpointId, actor: actor as never, held }
}

async function consume(w: Wired, job: WebhookJob, attempts: number) {
  const outcome = { acked: false, retried: false }
  const message = {
    id: 'm',
    timestamp: new Date(),
    body: job,
    attempts,
    ack: () => {
      outcome.acked = true
    },
    retry: () => {
      outcome.retried = true
    },
  }
  await runWithEnv(w.h.env, { waitUntil: () => {} }, () =>
    consumeWebhooks({ queue: 'ms-webhooks', messages: [message] } as never, w.h.env),
  )
  return outcome
}

const endpointDown = () =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('down', { status: 503 })),
  )

describe('the webhook retry tail', () => {
  it('puts a parked delivery back on the webhook queue when its alarm fires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const w = await wire()
    endpointDown()

    const job: WebhookJob = {
      workspace_id: WS,
      endpoint_id: w.endpointId,
      event_id: 'evt_1',
      type: 'email.delivered',
      created_at: '2026-12-18T00:00:00.000Z',
      data: { email_id: 'em_1', to: ['a@example.com'] },
    }
    // The queue's sixth failure: the consumer hands the delivery to the actor.
    const first = await consume(w, job, 6)
    expect(first.acked).toBe(true)
    expect((await w.actor.health()).pending).toBe(1)

    // Not yet due: the alarm leaves it parked.
    await w.actor.alarm()
    expect(w.queued).toEqual([])
    expect((await w.actor.health()).pending).toBe(1)

    // Three hours on, the alarm hands it back to the queue.
    vi.setSystemTime(Date.now() + 3 * HOUR + 1000)
    await w.actor.alarm()
    expect(w.queued).toHaveLength(1)
    expect((await w.actor.health()).pending).toBe(0)

    // Nothing about the delivery was lost on the way round.
    const [retry] = w.queued
    expect(retry).toMatchObject({
      workspace_id: WS,
      endpoint_id: w.endpointId,
      event_id: 'evt_1',
      type: 'email.delivered',
      created_at: '2026-12-18T00:00:00.000Z',
      data: { email_id: 'em_1', to: ['a@example.com'] },
    })
    const parkedId = (
      await w.h.sql
        .prepare('SELECT id FROM webhook_deliveries WHERE event_id = ?')
        .bind('evt_1')
        .first<{ id: string }>()
    )?.id
    expect(retry?.delivery_id).toBe(parkedId)

    // And the consumer accepts it: the endpoint is back, so it is delivered.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200 })),
    )
    const second = await consume(w, retry!, 1)
    expect(second.acked).toBe(true)
    const row = await w.h.sql
      .prepare('SELECT status FROM webhook_deliveries WHERE id = ?')
      .bind(parkedId)
      .first<{ status: string }>()
    expect(row?.status).toBe('delivered')
  })

  it('walks 3h, 6h, 12h, 24h and then gives up, rather than looping', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const w = await wire()
    endpointDown()

    let job: WebhookJob = {
      workspace_id: WS,
      endpoint_id: w.endpointId,
      event_id: 'evt_2',
      type: 'email.bounced',
      created_at: '2026-12-18T00:00:00.000Z',
      data: {},
    }
    await consume(w, job, 6)

    for (const wait of [3, 6, 12, 24]) {
      expect(await w.held('pending:')).toHaveLength(1)
      // A little short of the wait: still parked.
      vi.setSystemTime(Date.now() + wait * HOUR - 60_000)
      await w.actor.alarm()
      expect(w.queued).toHaveLength(0)
      vi.setSystemTime(Date.now() + 120_000)
      await w.actor.alarm()
      expect(w.queued).toHaveLength(1)
      job = w.queued.splice(0)[0]!
      // A retried delivery gets one try per tail step, not six more queue ones.
      const outcome = await consume(w, job, 1)
      expect(outcome.retried).toBe(false)
      expect(outcome.acked).toBe(true)
    }

    expect(await w.held('pending:')).toHaveLength(0)
    expect(await w.held('abandoned:')).toHaveLength(1)
    await w.actor.alarm()
    expect(w.queued).toHaveLength(0)
  })

  it('keeps a delivery parked when the queue send fails, and retries it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const w = await wire()
    endpointDown()
    await consume(
      w,
      {
        workspace_id: WS,
        endpoint_id: w.endpointId,
        event_id: 'evt_3',
        type: 'email.sent',
        created_at: '2026-12-18T00:00:00.000Z',
        data: {},
      },
      6,
    )

    const realSend = w.h.env.WEBHOOKS_QUEUE.send
    w.h.env.WEBHOOKS_QUEUE.send = (async () => {
      throw new Error('queue unavailable')
    }) as never
    vi.setSystemTime(Date.now() + 3 * HOUR + 1000)
    await w.actor.alarm()
    expect((await w.actor.health()).pending).toBe(1)

    // Once the queue is back, the next alarm (re-armed by the failure) sends it.
    w.h.env.WEBHOOKS_QUEUE.send = realSend
    vi.setSystemTime(Date.now() + HOUR)
    await w.actor.alarm()
    expect(w.queued).toHaveLength(1)
    expect((await w.actor.health()).pending).toBe(0)
  })
})
