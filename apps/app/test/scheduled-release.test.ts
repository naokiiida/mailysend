import { doName, stableBucket } from '@mailysend/core'
import { ScheduleShardActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { describe, expect, it } from 'vitest'
import { claimFor, type Harness, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * A scheduled email, from POST /v1/emails to the send queue.
 *
 * The shard actor used to hand what was due to `env.RELEASE_SCHEDULED`, a hook
 * function nothing defines, and then delete the entries. So a scheduled email
 * was never sent, and the one record of when it was due was destroyed: it sat at
 * `scheduled` forever.
 *
 * This drives the real API, the real shard actor and a real database; the only
 * stand-in is the send queue, which is a capture list (delivery has its own
 * tests).
 */

const WS = 'ws_default'

interface Wired {
  h: Harness
  cookie: string
  jobs: { email_id: string }[]
  shard(emailId: string): { alarm(): Promise<void>; pending(): Promise<number> }
}

async function wire(): Promise<Wired> {
  const h = await harness()
  await verifiedDomain(h, 'acme.dev')
  const cookie = await sessionFor(h, await claimFor(h))

  const jobs: Wired['jobs'] = []
  h.env.SEND_QUEUE = {
    send: async (job: { email_id: string }) => void jobs.push(job),
    sendBatch: async (messages: { body: { email_id: string } }[]) =>
      void jobs.push(...messages.map((m) => m.body)),
  } as never

  // The shard reads `DB`, `BUCKET` and `SEND_QUEUE` from its env, as a Durable
  // Object does, so the registry is handed the same env object.
  const registry = new NodeActorRegistry(h.sql.db, h.env)
  registry.register('ScheduleShard', ScheduleShardActor)
  h.env.SCHEDULE_SHARD = registry.namespace('ScheduleShard') as never

  return {
    h,
    cookie,
    jobs,
    shard: (emailId) =>
      registry
        .namespace('ScheduleShard')
        .get(doName('ScheduleShard', WS, stableBucket(emailId, 8))) as never,
  }
}

async function schedule(w: Wired, atMs: number): Promise<string> {
  const res = await w.h.fetch('/v1/emails', {
    method: 'POST',
    cookie: w.cookie,
    body: JSON.stringify({
      from: 'team@acme.dev',
      to: ['ana@example.com'],
      subject: 'Later',
      text: 'Body.',
      scheduled_at: new Date(atMs).toISOString(),
    }),
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { id: string }).id
}

const statusOf = async (h: Harness, id: string) =>
  (
    await h.sql
      .prepare('SELECT status, state_rank FROM messages WHERE id = ?')
      .bind(id)
      .first<{ status: string; state_rank: number }>()
  )?.status

describe('releasing scheduled email', () => {
  it('sends what is due, once, and only then forgets it', async () => {
    const w = await wire()
    // Within the 60s the API tolerates, so it is due the moment it is accepted.
    const id = await schedule(w, Date.now() - 1000)
    expect(await statusOf(w.h, id)).toBe('scheduled')

    await w.shard(id).alarm()

    expect(w.jobs.map((j) => j.email_id)).toEqual([id])
    expect(await statusOf(w.h, id)).toBe('queued')
    expect(await w.shard(id).pending()).toBe(0)

    // A second alarm (or a redelivered one) has nothing left to release.
    await w.shard(id).alarm()
    expect(w.jobs).toHaveLength(1)
  })

  it('does not send a message that was canceled, and still clears its entry', async () => {
    const w = await wire()
    const id = await schedule(w, Date.now() - 1000)
    // The row changes first and the shard entry after, so an alarm can land
    // between the two: the entry is still there for a message already canceled.
    await w.h.sql
      .prepare("UPDATE messages SET status = 'canceled', state_rank = 80 WHERE id = ?")
      .bind(id)
      .run()

    await w.shard(id).alarm()

    expect(w.jobs).toHaveLength(0)
    expect(await statusOf(w.h, id)).toBe('canceled')
    expect(await w.shard(id).pending()).toBe(0)
  })

  it('does not lose the email when the queue is down: the entry stays and a retry sends it', async () => {
    const w = await wire()
    const id = await schedule(w, Date.now() - 1000)
    const queue = w.h.env.SEND_QUEUE as { send: (job: never) => Promise<void> }
    const working = queue.send
    queue.send = async () => {
      throw new Error('queue unavailable')
    }

    await w.shard(id).alarm()
    expect(w.jobs).toHaveLength(0)
    expect(await w.shard(id).pending()).toBe(1)
    expect(await statusOf(w.h, id)).toBe('scheduled')

    queue.send = working
    await w.shard(id).alarm()
    expect(w.jobs.map((j) => j.email_id)).toEqual([id])
    expect(await statusOf(w.h, id)).toBe('queued')
    expect(await w.shard(id).pending()).toBe(0)
  })

  it('leaves a message that is not due yet alone', async () => {
    const w = await wire()
    const id = await schedule(w, Date.now() + 3_600_000)
    await w.shard(id).alarm()
    expect(w.jobs).toHaveLength(0)
    expect(await statusOf(w.h, id)).toBe('scheduled')
    expect(await w.shard(id).pending()).toBe(1)
  })
})
