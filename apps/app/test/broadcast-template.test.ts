import { doName } from '@mailysend/core'
import { BroadcastActor, BroadcastCounterActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { beforeEach, describe, expect, it } from 'vitest'
import { consumeBroadcastPages } from '../src/server/consumers/broadcast.ts'
import { runWithEnv } from '../src/server/env.ts'
import { claimFor, type Harness, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * A broadcast that names a template. The id was stored and never read, so the
 * page worker sent the stored body, which for these is empty: a blank email.
 */

const WS = 'ws_default'

let h: Harness
let cookie: string
let audienceId: string
let queued: unknown[]
let retried: number
let sent: { to: string[]; subject: string; html?: string }[]
let registry: NodeActorRegistry

const call = (path: string, method: string, body?: unknown) =>
  h.fetch(path, { method, cookie, ...(body ? { body: JSON.stringify(body) } : {}) })

const post = async (path: string, body: unknown) => {
  const res = await call(path, 'POST', body)
  expect(res.status).toBeLessThan(300)
  return ((await res.json()) as { id: string }).id
}

beforeEach(async () => {
  h = await harness()
  await verifiedDomain(h, 'acme.dev')
  cookie = await sessionFor(h, await claimFor(h))
  queued = []
  retried = 0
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
  await post(`/v1/audiences/${audienceId}/contacts`, {
    email: 'a@example.com',
    first_name: 'Ada',
  })
})

const template = () =>
  post('/v1/templates', {
    name: 'Issue',
    engine: 'handlebars',
    subject: 'Template subject',
    html: '<p>Hello {{first_name}}</p><a href="{{unsubscribe_url}}">stop</a>',
  })

const create = (extra: Record<string, unknown>) =>
  post('/v1/broadcasts', {
    audience_id: audienceId,
    from: 'hello@acme.dev',
    subject: 'For {{first_name}}',
    // High enough that the first tick mints a token.
    throttle_per_minute: 1_000_000,
    ...extra,
  })

async function drain(id: string) {
  const stub = registry.namespace('Broadcast').get(doName('Broadcast', WS, id)) as never as {
    alarm(): Promise<void>
  }
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    await stub.alarm()
    const messages = queued.splice(0).map((body) => ({
      id: 'm',
      timestamp: new Date(),
      body,
      attempts: 1,
      ack() {},
      retry() {
        retried++
      },
    }))
    await runWithEnv(h.env, { waitUntil: () => {} }, () =>
      consumeBroadcastPages({ queue: 'ms-broadcast-pages', messages } as never, h.env),
    )
    if (sent.length > 0 || retried > 0) break
  }
}

describe('a template broadcast', () => {
  it('renders the template for each contact, under the broadcast subject', async () => {
    const templateId = await template()
    const id = await create({ template_id: templateId })
    expect((await call(`/v1/broadcasts/${id}/send`, 'POST', {})).status).toBe(200)
    await drain(id)

    expect(sent).toHaveLength(1)
    expect(sent[0]?.subject).toBe('For Ada')
    expect(sent[0]?.html).toContain('<p>Hello Ada</p>')
    expect(sent[0]?.html).toContain('href="{{unsubscribe_url}}"')
  })

  it('can be test-sent', async () => {
    const id = await create({ template_id: await template() })
    const res = await call(`/v1/broadcasts/${id}/test`, 'POST', { to: ['qa@example.com'] })
    expect(res.status).toBe(200)
    expect(sent[0]?.html).toContain('Hello')
  })

  it('is refused at send when the template is gone', async () => {
    const templateId = await template()
    const id = await create({ template_id: templateId })
    expect((await call(`/v1/templates/${templateId}`, 'DELETE')).status).toBe(200)
    expect((await call(`/v1/broadcasts/${id}/send`, 'POST', {})).status).toBe(422)
  })

  it('never sends blank mail when the template goes after sending started', async () => {
    const templateId = await template()
    const id = await create({ template_id: templateId })
    await call(`/v1/broadcasts/${id}/send`, 'POST', {})
    await call(`/v1/templates/${templateId}`, 'DELETE')
    await drain(id)
    expect(retried).toBeGreaterThan(0)
    expect(sent).toHaveLength(0)
  })

  it('leaves its template when a body is written over it', async () => {
    const id = await create({ template_id: await template() })
    await call(`/v1/broadcasts/${id}`, 'PATCH', { html: '<p>inline</p>' })
    const after = (await (await call(`/v1/broadcasts/${id}`, 'GET')).json()) as {
      template_id: string | null
    }
    expect(after.template_id).toBeNull()
  })
})

describe('a broadcast with no content at all', () => {
  it('is refused at send', async () => {
    const id = await create({})
    expect((await call(`/v1/broadcasts/${id}/send`, 'POST', {})).status).toBe(422)
  })
})
