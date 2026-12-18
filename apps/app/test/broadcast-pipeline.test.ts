import { doName, newId, r2Key } from '@mailysend/core'
import { BroadcastActor, BroadcastCounterActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { describe, expect, it } from 'vitest'
import { consumeBroadcastPages } from '../src/server/consumers/broadcast.ts'
import { runWithEnv } from '../src/server/env.ts'
import { type Harness, harness, verifiedDomain } from './harness.ts'

/**
 * A broadcast, from the coordinator's tick to the recipient's inbox.
 *
 * Three separate seams were open at once, and each one alone left a broadcast
 * sitting at "sending, 0 of N" with nothing reported as failed:
 *
 *  - the coordinator handed its page jobs to a hook function nothing defined,
 *    so no job ever reached the queue;
 *  - the page worker read `from` out of the stored body, which is written from
 *    the content fields only;
 *  - nothing ever moved the row out of `sending` once the last range was done.
 *
 * So this drives the real coordinator, the real page worker and the real send
 * path against a real database, and only stands in for the two edges: the page
 * queue (a capture list, drained by hand) and the send queue (a capture list).
 */

const WS = 'ws_default'

interface Wired {
  h: Harness
  queued: unknown[]
  sent: { from: string; to: string[]; subject: string; reply_to?: string[] }[]
  broadcast: ReturnType<NodeActorRegistry['namespace']>
}

async function wire(): Promise<Wired> {
  const h = await harness()
  await verifiedDomain(h, 'acme.dev')

  const queued: unknown[] = []
  const sent: Wired['sent'] = []
  h.env.BROADCAST_QUEUE = {
    send: async (body: unknown) => void queued.push(body),
    sendBatch: async (messages: { body: unknown }[]) =>
      void queued.push(...messages.map((m) => m.body)),
  } as never
  // Accepting a broadcast message files it and enqueues a send job; delivery is
  // the send consumer's business and has its own tests. What the page worker is
  // responsible for is the request inside that job.
  h.env.SEND_QUEUE = {
    send: async (job: { envelope?: { request: Wired['sent'][number] } }) => {
      if (job.envelope) sent.push(job.envelope.request)
    },
    sendBatch: async () => {},
  } as never

  // The coordinator reads `DB` and `BROADCAST_QUEUE` from its env, exactly as a
  // Durable Object does, so the registry is handed the same env object.
  const registry = new NodeActorRegistry(h.sql.db, h.env)
  registry.register('Broadcast', BroadcastActor)
  registry.register('BroadcastCounter', BroadcastCounterActor)
  h.env.BROADCAST = registry.namespace('Broadcast') as never
  h.env.BROADCAST_COUNTER = registry.namespace('BroadcastCounter') as never

  return { h, queued, sent, broadcast: registry.namespace('Broadcast') }
}

interface SeedContact {
  email: string
  first_name?: string | null
  last_name?: string | null
  data?: Record<string, unknown> | null
}

interface SeedBody {
  subject: string
  html: string | null
  text: string | null
}

async function seed(h: Harness, input: (string | SeedContact)[], body?: SeedBody) {
  const contacts = input.map((c) => (typeof c === 'string' ? { email: c } : c) as SeedContact)
  const emails = contacts.map((c) => c.email)
  const now = new Date().toISOString()
  const audienceId = newId('audience')
  const broadcastId = newId('broadcast')
  await h.sql
    .prepare('INSERT INTO audiences (id, workspace_id, name, created_at) VALUES (?,?,?,?)')
    .bind(audienceId, WS, 'Staff', now)
    .run()

  const ids: string[] = []
  for (const contact of contacts) {
    const id = newId('contact')
    ids.push(id)
    await h.sql
      .prepare(
        `INSERT INTO contacts (id, workspace_id, audience_id, email, first_name, last_name, data,
                               created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        id,
        WS,
        audienceId,
        contact.email,
        contact.first_name ?? null,
        contact.last_name ?? null,
        contact.data ? JSON.stringify(contact.data) : null,
        now,
        now,
      )
      .run()
  }

  await h.sql
    .prepare(
      `INSERT INTO broadcasts (id, workspace_id, name, audience_id, from_address, reply_to, subject,
                               status, throttle_per_minute, total_recipients, started_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,'sending',?,?,?,?,?)`,
    )
    // A throttle this high mints every token a tick could want, so the test is
    // about the plumbing and not about waiting out a rate limit.
    .bind(
      broadcastId,
      WS,
      'Launch',
      audienceId,
      'team@acme.dev',
      JSON.stringify(['reply@acme.dev']),
      'Hello',
      6_000_000,
      emails.length,
      now,
      now,
      now,
    )
    .run()

  // Exactly what `storeBodies` writes: content fields, and no sender.
  await h.blob.put(
    r2Key.broadcastBody(WS, broadcastId),
    JSON.stringify({
      ...(body ?? { subject: 'Hello', html: '<p>Hi</p>', text: null }),
      preview_text: null,
    }),
  )

  return { broadcastId, ids: ids.sort() }
}

async function runBroadcast(w: Wired, broadcastId: string, ids: string[], total: number) {
  const stub = w.broadcast.get(doName('Broadcast', WS, broadcastId)) as never as {
    prepare(input: unknown): Promise<void>
    alarm(): Promise<void>
  }
  await stub.prepare({
    broadcastId,
    workspaceId: WS,
    throttlePerMinute: 6_000_000,
    totalRecipients: total,
    minId: ids[0],
    maxId: ids.at(-1),
  })
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await stub.alarm()
    const jobs = w.queued.splice(0)
    const messages = jobs.map((body) => ({
      id: 'm',
      timestamp: new Date(),
      body,
      attempts: 1,
      ack() {},
      retry() {
        throw new Error('a page was retried')
      },
    }))
    await runWithEnv(w.h.env, { waitUntil: () => {} }, () =>
      consumeBroadcastPages({ queue: 'ms-broadcast-pages', messages } as never, w.h.env),
    )
    const row = await w.h.sql
      .prepare('SELECT status FROM broadcasts WHERE id = ?')
      .bind(broadcastId)
      .first<{ status: string }>()
    if (row?.status === 'sent') break
  }
}

describe('merge fields in a broadcast', () => {
  it('expands per-contact fields, escapes html, and leaves the unsubscribe placeholder alone', async () => {
    const w = await wire()
    const { broadcastId, ids } = await seed(
      w.h,
      [
        { email: 'a@example.com', first_name: '太郎', last_name: '山田', data: { plan: 'Pro' } },
        { email: 'b@example.com', first_name: '<b>Eve</b>', data: { plan: '5 > 3 & "x"' } },
        { email: 'c@example.com' },
      ],
      {
        subject: 'Hi {{first_name}}',
        html: '<p>Hello {{first_name}} {{last_name}} ({{email}}) on {{plan}} / {{contact.first_name}}</p><a href="{{unsubscribe_url}}">u</a>',
        text: 'Hello {{first_name}} {{default plan "none"}}',
      },
    )
    await runBroadcast(w, broadcastId, ids, 3)

    const by = Object.fromEntries(w.sent.map((m) => [m.to[0], m])) as Record<string, any>
    expect(Object.keys(by).sort()).toEqual(['a@example.com', 'b@example.com', 'c@example.com'])

    expect(by['a@example.com'].subject).toBe('Hi 太郎')
    expect(by['a@example.com'].html).toContain(
      '<p>Hello 太郎 山田 (a@example.com) on Pro / 太郎</p>',
    )
    expect(by['a@example.com'].text).toBe('Hello 太郎 Pro')

    // contact data is never markup, in the html part; in text it is verbatim.
    expect(by['b@example.com'].html).toContain('&lt;b&gt;Eve&lt;/b&gt;')
    expect(by['b@example.com'].html).not.toContain('<b>Eve')
    expect(by['b@example.com'].html).toContain('5 &gt; 3 &amp; &quot;x&quot;')
    expect(by['b@example.com'].subject).toBe('Hi <b>Eve</b>')

    // Missing values render empty, and the contact still gets its mail.
    expect(by['c@example.com'].subject).toBe('Hi ')
    expect(by['c@example.com'].text).toBe('Hello  none')

    // The send consumer resolves this per message, so it must survive.
    for (const m of w.sent) expect(m.html).toContain('href="{{unsubscribe_url}}"')
  })
})

describe('a broadcast end to end', () => {
  it('queues its page jobs, sends every recipient once, and ends as sent', async () => {
    const w = await wire()
    const emails = ['a@example.com', 'b@example.com', 'c@example.com']
    const { broadcastId, ids } = await seed(w.h, emails)

    // Names must match what `actorFor` in the API builds, so the page worker's
    // `advance` call lands on the coordinator this test started.
    const name = doName('Broadcast', WS, broadcastId)
    const stub = w.broadcast.get(name) as never as {
      prepare(input: unknown): Promise<void>
      alarm(): Promise<void>
    }
    await stub.prepare({
      broadcastId,
      workspaceId: WS,
      throttlePerMinute: 6_000_000,
      totalRecipients: emails.length,
      minId: ids[0],
      maxId: ids.at(-1),
    })

    let dispatched = 0
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      await stub.alarm()
      const jobs = w.queued.splice(0)
      dispatched += jobs.length
      const messages = jobs.map((body) => ({
        id: 'm',
        timestamp: new Date(),
        body,
        attempts: 1,
        ack() {},
        retry() {
          throw new Error('a page was retried')
        },
      }))
      await runWithEnv(w.h.env, { waitUntil: () => {} }, () =>
        consumeBroadcastPages({ queue: 'ms-broadcast-pages', messages } as never, w.h.env),
      )
      const row = await w.h.sql
        .prepare('SELECT status FROM broadcasts WHERE id = ?')
        .bind(broadcastId)
        .first<{ status: string }>()
      if (row?.status === 'sent') break
    }

    // 1. The coordinator reached the queue at all.
    expect(dispatched).toBeGreaterThan(0)

    // 2. Everyone got the message exactly once, from the broadcast's own sender.
    expect(w.sent.map((m) => m.to[0]).sort()).toEqual([...emails].sort())
    for (const message of w.sent) {
      expect(message.from).toBe('team@acme.dev')
      expect(message.reply_to).toEqual(['reply@acme.dev'])
      expect(message.subject).toBe('Hello')
    }

    // 3. The row the dashboard lists is no longer "sending".
    const row = await w.h.sql
      .prepare('SELECT status, sent_at FROM broadcasts WHERE id = ?')
      .bind(broadcastId)
      .first<{ status: string; sent_at: string | null }>()
    expect(row?.status).toBe('sent')
    expect(row?.sent_at).toBeTruthy()

    // 4. Every claim was filled in, so the reconciler has nothing to chase.
    const claims = await w.h.sql
      .prepare(
        'SELECT COUNT(*) AS n FROM broadcast_sends WHERE broadcast_id = ? AND message_id IS NULL',
      )
      .bind(broadcastId)
      .first<{ n: number }>()
    expect(claims?.n).toBe(0)
  })

  it('does not mark a canceled broadcast as sent', async () => {
    const w = await wire()
    const { broadcastId, ids } = await seed(w.h, ['a@example.com'])
    const stub = w.broadcast.get(doName('Broadcast', WS, broadcastId)) as never as {
      prepare(input: unknown): Promise<void>
      cancel(): Promise<void>
      alarm(): Promise<void>
    }
    await stub.prepare({
      broadcastId,
      workspaceId: WS,
      throttlePerMinute: 6_000_000,
      totalRecipients: 1,
      minId: ids[0],
      maxId: ids[0],
    })
    await w.h.sql
      .prepare("UPDATE broadcasts SET status = 'canceled' WHERE id = ?")
      .bind(broadcastId)
      .run()
    await stub.cancel()
    await stub.alarm()

    const row = await w.h.sql
      .prepare('SELECT status FROM broadcasts WHERE id = ?')
      .bind(broadcastId)
      .first<{ status: string }>()
    expect(row?.status).toBe('canceled')
    expect(w.sent).toHaveLength(0)
  })
})
