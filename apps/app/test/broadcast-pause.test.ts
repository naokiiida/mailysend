import { DatabaseSync } from 'node:sqlite'
import { kvKey, newId } from '@mailysend/core'
import { NodeKv } from '@mailysend/platform/node'
import { describe, expect, it } from 'vitest'
import { claimFor, harness, sessionFor } from './harness.ts'

/**
 * Pause and cancel write a KV flag before anything else. It was written with a
 * 5 second TTL, which Workers KV rejects (the minimum is 60), so both threw and
 * the send carried on. The in-memory and SQLite stand-ins took any TTL.
 */

describe.each(['pause', 'cancel'])('POST /v1/broadcasts/:id/%s', (action) => {
  it('works against a KV that enforces the minimum TTL, and leaves a flag that lasts', async () => {
    const h = await harness()
    const cookie = await sessionFor(h, await claimFor(h))
    const db = new DatabaseSync(':memory:')
    const cache = new NodeKv(db, 'cache')
    h.env.CACHE = cache as never
    h.env.BROADCAST = { get: () => ({ pause: async () => {}, cancel: async () => {} }) } as never

    const id = newId('broadcast')
    const now = new Date().toISOString()
    await h.sql
      .prepare(
        `INSERT INTO broadcasts (id, workspace_id, status, created_at, updated_at)
         VALUES (?, 'ws_default', 'sending', ?, ?)`,
      )
      .bind(id, now, now)
      .run()

    const res = await h.fetch(`/v1/broadcasts/${id}/${action}`, { method: 'POST', cookie })
    expect(res.status).toBe(200)

    const key = kvKey.broadcastFlag('ws_default', id)
    const [flag] = (await cache.list({ prefix: key })).keys
    // Still there long after a minute: a queued page must not find it expired.
    expect((flag?.expiration ?? 0) - Date.now() / 1000).toBeGreaterThan(86_400)
  })
})

describe('NodeKv', () => {
  it('refuses a TTL that Workers KV would refuse', async () => {
    const kv = new NodeKv(new DatabaseSync(':memory:'), 'cache')
    await expect(kv.put('k', 'v', { expirationTtl: 59 })).rejects.toThrow('at least 60')
    await expect(kv.put('k', 'v', { expirationTtl: 60 })).resolves.toBeUndefined()
  })
})
