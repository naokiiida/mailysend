import { doName, newId, r2Key } from '@mailysend/core'
import { BroadcastActor, BroadcastCounterActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { beforeEach, describe, expect, it } from 'vitest'
import { runCron, startDueBroadcasts } from '../src/server/cron.ts'
import { runWithEnv } from '../src/server/env.ts'
import { claimFor, type Harness, harness, sessionFor } from './harness.ts'

/**
 * A scheduled broadcast has to start when it comes due.
 *
 * `POST /send` with `scheduled_at` only wrote `status = 'scheduled'`, and no
 * tick anywhere looked for such a row, so it stayed scheduled forever. This
 * drives the real minute tick against a real database and the real coordinator;
 * the only stand-in is a counter wrapped around `prepare`, because "started
 * exactly once" is the property two overlapping ticks could break.
 */

const WS = 'ws_default'
const TICK = '* * * * *'

let h: Harness
let cookie: string
let prepared: { broadcastId: string; totalRecipients: number }[]
let registry: NodeActorRegistry

beforeEach(async () => {
  h = await harness()
  cookie = await sessionFor(h, await claimFor(h))
  prepared = []

  registry = new NodeActorRegistry(h.sql.db, h.env)
  registry.register('Broadcast', BroadcastActor)
  registry.register('BroadcastCounter', BroadcastCounterActor)
  const real = registry.namespace('Broadcast')
  h.env.BROADCAST = {
    get(name: string) {
      const stub = real.get(name) as never as {
        prepare(input: { broadcastId: string; totalRecipients: number }): Promise<void>
        status(): Promise<unknown>
        cancel(): Promise<void>
      }
      return {
        prepare: async (input: { broadcastId: string; totalRecipients: number }) => {
          prepared.push(input)
          return stub.prepare(input)
        },
        status: () => stub.status(),
        cancel: () => stub.cancel(),
      }
    },
  } as never
  h.env.BROADCAST_COUNTER = registry.namespace('BroadcastCounter') as never
})

async function seed(emails: string[], scheduledAt: string, status = 'scheduled') {
  const now = new Date().toISOString()
  const audienceId = newId('audience')
  const broadcastId = newId('broadcast')
  await h.sql
    .prepare('INSERT INTO audiences (id, workspace_id, name, created_at) VALUES (?,?,?,?)')
    .bind(audienceId, WS, 'Staff', now)
    .run()
  for (const email of emails) await addContact(audienceId, email)
  await h.sql
    .prepare(
      `INSERT INTO broadcasts (id, workspace_id, name, audience_id, from_address, subject, status,
                               scheduled_at, total_recipients, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      broadcastId,
      WS,
      'Launch',
      audienceId,
      'team@acme.dev',
      'Hello',
      status,
      scheduledAt,
      emails.length,
      now,
      now,
    )
    .run()
  return { audienceId, broadcastId }
}

async function addContact(audienceId: string, email: string) {
  const now = new Date().toISOString()
  await h.sql
    .prepare(
      `INSERT INTO contacts (id, workspace_id, audience_id, email, created_at, updated_at)
       VALUES (?,?,?,?,?,?)`,
    )
    .bind(newId('contact'), WS, audienceId, email, now, now)
    .run()
}

const tick = () => runWithEnv(h.env, { waitUntil: () => {} }, () => runCron(TICK, h.env))
const minutesFromNow = (n: number) => new Date(Date.now() + n * 60_000).toISOString()

const rowOf = (id: string) =>
  h.sql
    .prepare('SELECT status, started_at, total_recipients FROM broadcasts WHERE id = ?')
    .bind(id)
    .first<{ status: string; started_at: string | null; total_recipients: number }>()

describe('scheduled broadcasts', () => {
  it('starts one that has come due: sending, stamped, and prepared on the coordinator', async () => {
    const { broadcastId } = await seed(['a@example.com', 'b@example.com'], minutesFromNow(-1))

    await tick()

    const row = await rowOf(broadcastId)
    expect(row?.status).toBe('sending')
    expect(row?.started_at).not.toBeNull()
    expect(prepared).toHaveLength(1)

    const actor = registry
      .namespace('Broadcast')
      .get(doName('Broadcast', WS, broadcastId)) as never as {
      status(): Promise<{
        state: { status: string; totalRecipients: number } | null
        ranges: unknown[]
      }>
    }
    const live = await actor.status()
    expect(live.state?.status).toBe('sending')
    expect(live.state?.totalRecipients).toBe(2)
    expect(live.ranges.length).toBeGreaterThan(0)
  })

  it('leaves one that is not due yet alone', async () => {
    const { broadcastId } = await seed(['a@example.com'], minutesFromNow(30))
    await tick()
    expect((await rowOf(broadcastId))?.status).toBe('scheduled')
    expect(prepared).toHaveLength(0)
  })

  it('starts it exactly once however many ticks overlap', async () => {
    const { broadcastId } = await seed(['a@example.com'], minutesFromNow(-1))
    // Straight to the step under test: whole ticks share one in-process SQLite
    // handle here and cannot interleave their sweep transactions, which two
    // instances on separate connections can.
    await Promise.all([
      startDueBroadcasts(h.env),
      startDueBroadcasts(h.env),
      startDueBroadcasts(h.env),
    ])
    await tick()
    expect(prepared.filter((p) => p.broadcastId === broadcastId)).toHaveLength(1)
    expect((await rowOf(broadcastId))?.status).toBe('sending')
  })

  it('re-resolves the audience at start time, not at scheduling time', async () => {
    const { broadcastId, audienceId } = await seed(['a@example.com'], minutesFromNow(-1))
    await addContact(audienceId, 'b@example.com')
    await addContact(audienceId, 'c@example.com')

    await tick()

    expect(prepared[0]?.totalRecipients).toBe(3)
    expect((await rowOf(broadcastId))?.total_recipients).toBe(3)
  })

  it('cancels, rather than retrying forever, one whose audience is now empty', async () => {
    const { broadcastId } = await seed(['a@example.com'], minutesFromNow(-1))
    await h.sql.prepare('UPDATE contacts SET unsubscribed = 1').run()

    await tick()
    await tick()

    expect((await rowOf(broadcastId))?.status).toBe('canceled')
    expect(prepared).toHaveLength(0)
  })

  it('does not start one that was cancelled while it waited', async () => {
    const { broadcastId } = await seed(['a@example.com'], minutesFromNow(-1))

    const res = await h.fetch(`/v1/broadcasts/${broadcastId}/cancel`, { method: 'POST', cookie })
    expect(res.status).toBe(200)

    await tick()

    expect((await rowOf(broadcastId))?.status).toBe('canceled')
    expect(prepared).toHaveLength(0)
  })

  it('still lets the API schedule one, and the tick then starts it', async () => {
    const { broadcastId } = await seed(['a@example.com'], minutesFromNow(60), 'draft')
    // Sending needs something to send; `POST /v1/broadcasts` stores this.
    await h.blob.put(
      r2Key.broadcastBody(WS, broadcastId),
      JSON.stringify({ subject: 'Hello', html: '<p>Hi</p>', text: null }),
    )
    const res = await h.fetch(`/v1/broadcasts/${broadcastId}/send`, {
      method: 'POST',
      cookie,
      body: JSON.stringify({ scheduled_at: minutesFromNow(60) }),
    })
    expect(res.status).toBe(200)
    expect((await rowOf(broadcastId))?.status).toBe('scheduled')

    await h.sql
      .prepare('UPDATE broadcasts SET scheduled_at = ? WHERE id = ?')
      .bind(minutesFromNow(-1), broadcastId)
      .run()
    await tick()
    expect((await rowOf(broadcastId))?.status).toBe('sending')
  })
})
