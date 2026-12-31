import { doName, newId } from '@mailysend/core'
import { BroadcastActor, BroadcastCounterActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AB_EVALUATION_MS, assignVariant, isHeldOut } from '../src/server/broadcast-ab.ts'
import { consumeBroadcastPages } from '../src/server/consumers/broadcast.ts'
import { runCron } from '../src/server/cron.ts'
import { runWithEnv } from '../src/server/env.ts'
import { claimFor, type Harness, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * An A/B test, from send to holdout. Variants were stored and reported, and
 * nothing ever assigned one, held anyone back or picked a winner: everyone got
 * the default subject at once.
 */

const WS = 'ws_default'
const CONTACTS = 60

let h: Harness
let cookie: string
let audienceId: string
let queued: unknown[]
let sent: { to: string[]; subject: string }[]
let registry: NodeActorRegistry

const call = (path: string, method: string, body?: unknown) =>
  h.fetch(path, { method, cookie, ...(body ? { body: JSON.stringify(body) } : {}) })

const post = async (path: string, body: unknown) => {
  const res = await call(path, 'POST', body)
  expect(res.status).toBeLessThan(300)
  return ((await res.json()) as { id: string }).id
}

beforeEach(async () => {
  vi.useRealTimers()
  h = await harness()
  await verifiedDomain(h, 'acme.dev')
  cookie = await sessionFor(h, await claimFor(h))
  queued = []
  sent = []
  h.env.BROADCAST_QUEUE = {
    send: async (body: unknown) => void queued.push(body),
    sendBatch: async (messages: { body: unknown }[]) =>
      void queued.push(...messages.map((m) => m.body)),
  } as never
  h.env.SEND_QUEUE = {
    send: async (job: { envelope?: { request: (typeof sent)[number] } }) => {
      if (job.envelope) sent.push(job.envelope.request)
    },
    sendBatch: async () => {},
  } as never
  registry = new NodeActorRegistry(h.sql.db, h.env)
  registry.register('Broadcast', BroadcastActor)
  registry.register('BroadcastCounter', BroadcastCounterActor)
  h.env.BROADCAST = registry.namespace('Broadcast') as never
  h.env.BROADCAST_COUNTER = registry.namespace('BroadcastCounter') as never

  audienceId = await post('/v1/audiences', { name: 'Newsletter' })
  const now = new Date().toISOString()
  for (let i = 0; i < CONTACTS; i++) {
    await h.sql
      .prepare(
        `INSERT INTO contacts (id, workspace_id, audience_id, email, created_at, updated_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .bind(newId('contact'), WS, audienceId, `c${i}@example.com`, now, now)
      .run()
  }
})

async function start(holdout: number) {
  const id = await post('/v1/broadcasts', {
    audience_id: audienceId,
    from: 'hello@acme.dev',
    subject: 'Default',
    html: '<p>Hi</p>',
    throttle_per_minute: 1_000_000,
    variants: [
      { key: 'a', subject: 'Subject A', weight: 50 },
      { key: 'b', subject: 'Subject B', weight: 50 },
    ],
    holdout_percent: holdout,
    winner_metric: 'opens',
  })
  expect((await call(`/v1/broadcasts/${id}/send`, 'POST', {})).status).toBe(200)
  return id
}

async function drain(id: string) {
  const stub = registry.namespace('Broadcast').get(doName('Broadcast', WS, id)) as never as {
    alarm(): Promise<void>
    status(): Promise<{ state: { status: string } }>
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await stub.alarm()
    const messages = queued.splice(0).map((body) => ({
      id: 'm',
      timestamp: new Date(),
      body,
      attempts: 1,
      ack() {},
      retry() {
        throw new Error('a page was retried')
      },
    }))
    await runWithEnv(h.env, { waitUntil: () => {} }, () =>
      consumeBroadcastPages({ queue: 'ms-broadcast-pages', messages } as never, h.env),
    )
    if ((await stub.status()).state.status === 'complete') return
  }
  throw new Error('the pass never finished')
}

const tick = () => runWithEnv(h.env, { waitUntil: () => {} }, () => runCron('* * * * *', h.env))

/** The tick, run as though the evaluation window had passed. */
async function tickAfterWindow() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + AB_EVALUATION_MS + 1_000)
  await tick()
  vi.useRealTimers()
}

const row = (id: string) =>
  h.sql
    .prepare('SELECT status, winner_variant, winner_inconclusive FROM broadcasts WHERE id = ?')
    .bind(id)
    .first<{ status: string; winner_variant: string | null; winner_inconclusive: number | null }>()

const recipients = () => sent.map((m) => m.to[0])

describe('an A/B test', () => {
  it('splits the whole list between the variants when nothing is held out', async () => {
    const id = await start(0)
    await drain(id)

    expect(new Set(recipients()).size).toBe(CONTACTS)
    expect(new Set(sent.map((m) => m.subject))).toEqual(new Set(['Subject A', 'Subject B']))
    expect((await row(id))?.status).toBe('sent')
  })

  it('holds the holdout back, then sends it the winner once', async () => {
    const id = await start(50)
    await drain(id)
    const tested = sent.length
    expect(tested).toBeGreaterThan(0)
    expect(tested).toBeLessThan(CONTACTS)
    expect((await row(id))?.status).toBe('sending')

    // Variant b's readers open, a's do not.
    await h.sql
      .prepare(
        `UPDATE messages SET state_rank = 30, status = 'sent',
                open_count = CASE WHEN subject = 'Subject B' THEN 1 ELSE 0 END
          WHERE broadcast_id = ?`,
      )
      .bind(id)
      .run()

    // Too early: nothing moves.
    await tick()
    await drain(id)
    expect(sent).toHaveLength(tested)

    await tickAfterWindow()
    await drain(id)

    expect(sent).toHaveLength(CONTACTS)
    expect(new Set(recipients()).size).toBe(CONTACTS)
    expect(sent.slice(tested).every((m) => m.subject === 'Subject B')).toBe(true)
    expect(await row(id)).toMatchObject({
      status: 'sent',
      winner_variant: 'b',
      winner_inconclusive: 0,
    })
  })

  it('names no winner when there is nothing to tell them apart, and still sends everyone', async () => {
    const id = await start(50)
    await drain(id)
    await tickAfterWindow()
    await drain(id)

    expect(new Set(recipients()).size).toBe(CONTACTS)
    expect(await row(id)).toMatchObject({
      status: 'sent',
      winner_variant: null,
      winner_inconclusive: 1,
    })
  })

  it('survives a pause and resume while waiting for its winner', async () => {
    const id = await start(50)
    await drain(id)
    const tested = sent.length
    await call(`/v1/broadcasts/${id}/pause`, 'POST')
    await tickAfterWindow()
    expect(sent).toHaveLength(tested)
    expect((await row(id))?.status).toBe('paused')

    await call(`/v1/broadcasts/${id}/resume`, 'POST')
    await drain(id)
    await tickAfterWindow()
    await drain(id)
    expect(new Set(recipients()).size).toBe(CONTACTS)
    expect((await row(id))?.status).toBe('sent')
  })

  it('does not send a canceled holdout', async () => {
    const id = await start(50)
    await drain(id)
    const tested = sent.length
    await call(`/v1/broadcasts/${id}/cancel`, 'POST')
    await tickAfterWindow()
    expect(queued).toHaveLength(0)
    expect(sent).toHaveLength(tested)
  })
})

describe('assignment', () => {
  it('keeps the holdout and the variant split independent', () => {
    const variants = [
      { key: 'a', weight: 50 },
      { key: 'b', weight: 50 },
    ]
    const broadcast = newId('broadcast')
    const counts = { held: 0, a: 0, b: 0 }
    for (let i = 0; i < 20_000; i++) {
      const contact = newId('contact')
      if (isHeldOut(contact, broadcast, 20)) counts.held++
      else counts[assignVariant(contact, broadcast, variants)?.key as 'a' | 'b']++
    }
    expect(counts.held / 20_000).toBeGreaterThan(0.18)
    expect(counts.held / 20_000).toBeLessThan(0.22)
    expect(counts.a / (counts.a + counts.b)).toBeGreaterThan(0.47)
    expect(counts.a / (counts.a + counts.b)).toBeLessThan(0.53)
  })
})
