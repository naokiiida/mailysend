import { signTrackingToken } from '@mailysend/core'
import { beforeEach, describe, expect, it } from 'vitest'
import { handleUnsubscribe } from '../src/server/tracking.ts'
import { claimFor, type Harness, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * Broadcast stats only ever counted `sent`: the dispatch consumer bumped that
 * one counter and nothing else did, so delivered, opened, clicked, bounced,
 * complained and unsubscribed read zero however the recipients behaved
 * (seen live: three messages delivered, broadcast stats delivered 0). The
 * per-variant numbers were all zero too, so an A/B test could never be called.
 *
 * The stats are now read from the messages themselves, one count per
 * recipient message.
 */

let h: Harness
let cookie: string
let broadcastId: string

beforeEach(async () => {
  h = await harness()
  await verifiedDomain(h, 'acme.dev')
  cookie = await sessionFor(h, await claimFor(h))
  const audience = await h.fetch('/v1/audiences', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ name: 'Newsletter' }),
  })
  const audienceId = ((await audience.json()) as { id: string }).id
  const created = await h.fetch('/v1/broadcasts', {
    method: 'POST',
    cookie,
    body: JSON.stringify({
      audience_id: audienceId,
      from: 'hello@acme.dev',
      subject: 'Issue 1',
      html: '<p>Hi</p>',
    }),
  })
  broadcastId = ((await created.json()) as { id: string }).id
})

interface Seed {
  id: string
  status: string
  rank: number
  delivered?: boolean
  opens?: number
  clicks?: number
  variant?: string
}

async function seed(rows: Seed[]) {
  const now = new Date().toISOString()
  for (const [i, row] of rows.entries()) {
    await h.sql
      .prepare(
        `INSERT INTO messages (id, workspace_id, from_address, to_addresses, subject, status, state_rank,
                               broadcast_id, contact_id, delivered_at, open_count, click_count, created_at)
         VALUES (?, 'ws_default', 'hello@acme.dev', ?, 'Issue 1', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        JSON.stringify([`r${i}@example.com`]),
        row.status,
        row.rank,
        broadcastId,
        `con_${i}`,
        row.delivered ? now : null,
        row.opens ?? 0,
        row.clicks ?? 0,
        now,
      )
      .run()
    await h.sql
      .prepare(
        `INSERT INTO broadcast_sends (workspace_id, broadcast_id, contact_id, message_id, variant, created_at)
         VALUES ('ws_default', ?, ?, ?, ?, ?)`,
      )
      .bind(broadcastId, `con_${i}`, row.id, row.variant ?? null, now)
      .run()
  }
}

type Stats = Record<string, number>
const read = async () =>
  (await (await h.fetch(`/v1/broadcasts/${broadcastId}`, { cookie })).json()) as {
    stats: Stats
    variants?: { key: string; stats: Stats }[]
  }

describe('broadcast stats count what happened to each message', () => {
  it('counts delivered, opened, clicked, bounced and complained once per message', async () => {
    await seed([
      { id: 'em_1', status: 'delivered', rank: 40, delivered: true },
      // Opened three times: one recipient, so one open.
      { id: 'em_2', status: 'opened', rank: 50, delivered: true, opens: 3 },
      { id: 'em_3', status: 'clicked', rank: 60, delivered: true, opens: 1, clicks: 2 },
      { id: 'em_4', status: 'bounced', rank: 95 },
      // A complaint means it reached the mailbox, whether or not the delivery
      // notification was ever recorded.
      { id: 'em_5', status: 'complained', rank: 90 },
      // Handed to the provider, nothing back yet.
      { id: 'em_6', status: 'sent', rank: 30 },
    ])

    const { stats } = await read()
    expect(stats).toMatchObject({
      sent: 6,
      delivered: 4,
      opened: 2,
      clicked: 1,
      bounced: 1,
      complained: 1,
      unsubscribed: 0,
    })
  })

  it('counts a delivery whose notification arrived after the open', async () => {
    // The ladder drops a `delivered` that lands after `opened`, so
    // delivered_at stays null; the open still proves delivery.
    await seed([{ id: 'em_1', status: 'opened', rank: 50, opens: 1 }])
    expect((await read()).stats.delivered).toBe(1)
  })

  it('does not count a message that failed or is still queued as sent', async () => {
    await seed([
      { id: 'em_1', status: 'queued', rank: 10 },
      { id: 'em_2', status: 'failed', rank: 96 },
      { id: 'em_3', status: 'sent', rank: 30 },
    ])
    expect((await read()).stats.sent).toBe(1)
  })

  it('counts a one-click unsubscribe against the broadcast', async () => {
    await seed([{ id: 'em_1', status: 'delivered', rank: 40, delivered: true }])
    const token = await signTrackingToken(h.env.MS_SECRET, {
      emailId: 'em_1',
      workspaceId: 'ws_default',
    } as never)
    const res = await handleUnsubscribe(
      new Request(`https://mail.acme.dev/u/${token}`, { method: 'POST' }),
      h.env,
      token,
    )
    expect(res.status).toBe(200)
    // A second click is the same recipient.
    await handleUnsubscribe(
      new Request(`https://mail.acme.dev/u/${token}`, { method: 'POST' }),
      h.env,
      token,
    )

    expect((await read()).stats.unsubscribed).toBe(1)
  })

  it('splits the counts per A/B variant', async () => {
    for (const key of ['a', 'b']) {
      await h.sql
        .prepare(
          `INSERT INTO broadcast_variants (id, workspace_id, broadcast_id, key, subject, weight)
           VALUES (?, 'ws_default', ?, ?, ?, 50)`,
        )
        .bind(`bv_${key}`, broadcastId, key, `Subject ${key}`)
        .run()
    }
    await seed([
      { id: 'em_1', status: 'opened', rank: 50, delivered: true, opens: 1, variant: 'a' },
      { id: 'em_2', status: 'delivered', rank: 40, delivered: true, variant: 'a' },
      { id: 'em_3', status: 'delivered', rank: 40, delivered: true, variant: 'b' },
    ])

    const body = await read()
    const a = body.variants?.find((v) => v.key === 'a')?.stats
    const b = body.variants?.find((v) => v.key === 'b')?.stats
    expect(a).toMatchObject({ sent: 2, delivered: 2, opened: 1 })
    expect(b).toMatchObject({ sent: 1, delivered: 1, opened: 0 })
    expect(body.stats).toMatchObject({ sent: 3, delivered: 3, opened: 1 })
  })
})

/**
 * Apple Mail sends a bare `Mozilla/5.0` both when Mail Privacy Protection loads
 * the image in the background and when the reader really opens the message
 * (seen on a real Mac: macOS 26.7, Mail 16, an unread message still produced a
 * hit, from the reader's own network). Neither the user agent nor the IP tells
 * them apart, so those opens are counted in their own bucket instead of as
 * human opens. A click from the same message confirms a person was there.
 */
describe('opens that may be Apple Mail Privacy Protection', () => {
  const mppOpen = async (messageId: string) => {
    const now = new Date().toISOString()
    await h.sql
      .prepare(
        `INSERT INTO message_events (event_id, workspace_id, message_id, type, recipient, occurred_at,
                                     provider, audience_class, created_at)
         VALUES (?, 'ws_default', ?, 'opened', '0', ?, 'internal', 'mpp', ?)`,
      )
      .bind(`mpp:${messageId}`, messageId, now, now)
      .run()
  }

  it('counts an Apple-only open apart from human opens', async () => {
    await seed([
      { id: 'em_1', status: 'opened', rank: 50, delivered: true },
      { id: 'em_2', status: 'opened', rank: 50, delivered: true, opens: 1 },
      { id: 'em_3', status: 'delivered', rank: 40, delivered: true },
    ])
    await mppOpen('em_1')
    const { stats } = await read()
    expect(stats).toMatchObject({ delivered: 3, opened: 1, apple_opened: 1 })
  })

  it('treats a click as proof of an open, so that message leaves the Apple bucket', async () => {
    await seed([{ id: 'em_1', status: 'clicked', rank: 60, delivered: true, clicks: 1 }])
    await mppOpen('em_1')
    const { stats } = await read()
    expect(stats).toMatchObject({ opened: 1, clicked: 1, apple_opened: 0 })
  })
})
