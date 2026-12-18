import { beforeEach, describe, expect, it } from 'vitest'
import { claimFor, type Harness, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * The broadcast object never carried its body, so the draft page opened with
 * empty HTML and text boxes for a draft that had both stored. Resend's
 * broadcast object includes `html` and `text`; so does this one now.
 */

let h: Harness
let cookie: string
let audienceId: string

beforeEach(async () => {
  h = await harness()
  // The harness registers no counter actor; GET reads stats from it.
  ;(h.env as unknown as Record<string, unknown>).BROADCAST_COUNTER = {
    get: () => ({ read_: async () => ({}) }),
  }
  await verifiedDomain(h, 'acme.dev')
  cookie = await sessionFor(h, await claimFor(h))
  const created = await h.fetch('/v1/audiences', {
    method: 'POST',
    cookie,
    body: JSON.stringify({ name: 'Newsletter' }),
  })
  audienceId = ((await created.json()) as { id: string }).id
})

const create = async (body: Record<string, unknown>) => {
  const res = await h.fetch('/v1/broadcasts', {
    method: 'POST',
    cookie,
    body: JSON.stringify({
      audience_id: audienceId,
      from: 'hello@acme.dev',
      subject: 'Issue 1',
      ...body,
    }),
  })
  expect(res.status).toBeLessThan(300)
  return ((await res.json()) as { id: string }).id
}

const read = async (id: string) =>
  (await (await h.fetch(`/v1/broadcasts/${id}`, { cookie })).json()) as {
    html?: string | null
    text?: string | null
  }

describe('GET /v1/broadcasts/:id returns the stored body', () => {
  it('includes both html and text', async () => {
    const id = await create({
      html: '<p>こんにちは {{first_name}}</p>',
      text: 'こんにちは {{first_name}}',
    })
    const body = await read(id)
    expect(body.html).toBe('<p>こんにちは {{first_name}}</p>')
    expect(body.text).toBe('こんにちは {{first_name}}')
  })

  it('reports a missing part as null', async () => {
    const id = await create({ html: '<p>only html</p>' })
    const body = await read(id)
    expect(body.html).toBe('<p>only html</p>')
    expect(body.text).toBeNull()
  })

  it('reflects an update', async () => {
    const id = await create({ html: '<p>v1</p>' })
    await h.fetch(`/v1/broadcasts/${id}`, {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ html: '<p>v2</p>', text: 'v2' }),
    })
    const body = await read(id)
    expect(body.html).toBe('<p>v2</p>')
    expect(body.text).toBe('v2')
  })
})
