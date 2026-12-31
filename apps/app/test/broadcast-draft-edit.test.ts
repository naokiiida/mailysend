import { newId } from '@mailysend/core'
import { beforeEach, describe, expect, it } from 'vitest'
import { claimFor, type Harness, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * Editing a draft. The audience was never written, and a PATCH could not tell
 * "leave this alone" from "clear this", so a segment, a reply-to or an A/B test
 * once saved could not be taken off again.
 */

let h: Harness
let cookie: string
let first: string
let second: string

const post = async (path: string, body: unknown) => {
  const res = await h.fetch(path, { method: 'POST', cookie, body: JSON.stringify(body) })
  expect(res.status).toBeLessThan(300)
  return ((await res.json()) as { id: string }).id
}

beforeEach(async () => {
  h = await harness()
  await verifiedDomain(h, 'acme.dev')
  cookie = await sessionFor(h, await claimFor(h))
  first = await post('/v1/audiences', { name: 'Newsletter' })
  second = await post('/v1/audiences', { name: 'Staff' })
})

const segmentOf = async (audienceId: string) => {
  const id = newId('segment')
  const now = new Date().toISOString()
  await h.sql
    .prepare(
      `INSERT INTO segments (id, workspace_id, audience_id, name, expression, created_at, updated_at)
       VALUES (?, 'ws_default', ?, 'Pro', '{}', ?, ?)`,
    )
    .bind(id, audienceId, now, now)
    .run()
  return id
}

const create = (extra: Record<string, unknown> = {}) =>
  post('/v1/broadcasts', {
    audience_id: first,
    from: 'hello@acme.dev',
    subject: 'Issue 1',
    html: '<p>v1</p>',
    text: 'v1',
    ...extra,
  })

const patch = (id: string, body: unknown) =>
  h.fetch(`/v1/broadcasts/${id}`, { method: 'PATCH', cookie, body: JSON.stringify(body) })

const read = async (id: string) =>
  (await (await h.fetch(`/v1/broadcasts/${id}`, { cookie })).json()) as Record<string, any>

describe('PATCH /v1/broadcasts/:id', () => {
  it('saves a change of audience', async () => {
    const id = await create()
    expect((await patch(id, { audience_id: second })).status).toBe(200)
    expect((await read(id)).audience_id).toBe(second)
  })

  it('refuses to keep a segment that belongs to the old audience', async () => {
    const segment = await segmentOf(first)
    const id = await create({ segment_id: segment })
    expect((await patch(id, { audience_id: second })).status).toBe(422)
    expect((await read(id)).audience_id).toBe(first)
  })

  it('refuses an audience that does not exist', async () => {
    const id = await create()
    expect((await patch(id, { audience_id: `aud_${'0'.repeat(26)}` })).status).toBe(404)
  })

  it('goes back from a segment to the whole audience', async () => {
    const id = await create({ segment_id: await segmentOf(first) })
    await patch(id, { segment_id: null })
    expect((await read(id)).segment_id).toBeNull()
  })

  it('clears reply-to, name and preview text, and leaves them alone when omitted', async () => {
    const id = await create({ reply_to: 'r@acme.dev', name: 'March', preview_text: 'Peek' })
    await patch(id, { subject: 'Issue 2' })
    expect(await read(id)).toMatchObject({
      reply_to: ['r@acme.dev'],
      name: 'March',
      preview_text: 'Peek',
    })
    await patch(id, { reply_to: null, name: null, preview_text: null })
    expect(await read(id)).toMatchObject({ reply_to: null, name: null, preview_text: null })
  })

  it('switches an A/B test off, with its holdout and metric', async () => {
    const id = await create({
      variants: [
        { key: 'a', subject: 'A', weight: 50 },
        { key: 'b', subject: 'B', weight: 50 },
      ],
      holdout_percent: 20,
      winner_metric: 'clicks',
    })
    await patch(id, { variants: null })
    const after = await read(id)
    expect(after.variants).toBeUndefined()
    expect(after.holdout_percent).toBe(0)
    expect(after.winner_metric).toBeNull()
  })

  it('keeps a variant body the request does not mention', async () => {
    const variants = [
      { key: 'a', subject: 'A', weight: 50, html: '<p>only a</p>' },
      { key: 'b', subject: 'B', weight: 50 },
    ]
    const id = await create({ variants })
    await patch(id, { variants: variants.map(({ html, ...rest }) => rest) })
    const stored = await h.sql
      .prepare('SELECT html FROM broadcast_variants WHERE broadcast_id = ? AND key = ?')
      .bind(id, 'a')
      .first<{ html: string | null }>()
    expect(stored?.html).toBe('<p>only a</p>')
  })

  it('keeps the other part when one part is sent, and clears it when sent empty', async () => {
    const id = await create()
    await patch(id, { html: '<p>v2</p>' })
    expect(await read(id)).toMatchObject({ html: '<p>v2</p>', text: 'v1' })
    await patch(id, { text: '' })
    expect(await read(id)).toMatchObject({ html: '<p>v2</p>', text: '' })
  })
})
