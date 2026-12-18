import { doName, newId } from '@mailysend/core'
import { SegmentActor } from '@mailysend/durable'
import { NodeActorRegistry } from '@mailysend/platform/node'
import { describe, expect, it } from 'vitest'
import { harness } from './harness.ts'

/**
 * The hourly sweep, end to end.
 *
 * `opened_last_30d` stops matching with no write to the contact: the clock
 * crosses the boundary and yesterday's member silently stops qualifying. The
 * actor used to hand that work to a hook function nothing defined, so expired
 * members stayed in the segment forever. This drives the real actor against a
 * real database through the bindings its env really holds.
 */

const WS = 'ws_default'
const HOUR = 3600_000
const DAY = 86_400_000

describe('the segment boundary sweep', () => {
  it('drops members whose qualifying timestamp aged out of the window in the last hour', async () => {
    const h = await harness()
    const registry = new NodeActorRegistry(h.sql.db, h.env)
    registry.register('Segment', SegmentActor)
    const stub = registry.namespace('Segment').get(doName('Segment', WS)) as never as {
      register(r: unknown): Promise<void>
      alarm(): Promise<void>
    }

    const now = Date.now()
    const hourEnd = Math.floor(now / HOUR) * HOUR
    const at = (ms: number) => new Date(ms).toISOString()
    const stamp = at(now)

    const audienceId = newId('audience')
    const segmentId = newId('segment')
    await h.sql
      .prepare('INSERT INTO audiences (id, workspace_id, name, created_at) VALUES (?,?,?,?)')
      .bind(audienceId, WS, 'Staff', stamp)
      .run()
    await h.sql
      .prepare(
        `INSERT INTO segments (id, workspace_id, audience_id, name, expression, compiled, depends_on,
                               member_count, computed_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,2,?,?,?)`,
      )
      .bind(
        segmentId,
        WS,
        audienceId,
        'Engaged',
        'opened_last_30d',
        '{}',
        '[]',
        stamp,
        stamp,
        stamp,
      )
      .run()

    const contact = async (email: string, lastOpenAt: string) => {
      const id = newId('contact')
      await h.sql
        .prepare(
          `INSERT INTO contacts (id, workspace_id, audience_id, email, last_open_at, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)`,
        )
        .bind(id, WS, audienceId, email, lastOpenAt, stamp, stamp)
        .run()
      await h.sql
        .prepare(
          'INSERT INTO segment_members (workspace_id, segment_id, contact_id, created_at) VALUES (?,?,?,?)',
        )
        .bind(WS, segmentId, id, stamp)
        .run()
      return id
    }
    // Opened 30 days ago, inside the hour that has just ended: leaves now.
    const expired = await contact('old@acme.dev', at(hourEnd - 30 * DAY - HOUR / 2))
    // Opened five days ago: still qualifies, and is not in the swept range.
    const fresh = await contact('new@acme.dev', at(now - 5 * DAY))

    await stub.register({
      segmentId,
      workspaceId: WS,
      audienceId,
      timeWindows: [{ field: 'last_open_at', days: 30 }],
    })
    await stub.alarm()

    const { results } = await h.sql
      .prepare('SELECT contact_id FROM segment_members WHERE workspace_id = ? AND segment_id = ?')
      .bind(WS, segmentId)
      .all<{ contact_id: string }>()
    const members = results.map((r) => r.contact_id)
    expect(members).not.toContain(expired)
    expect(members).toContain(fresh)

    const row = await h.sql
      .prepare('SELECT member_count FROM segments WHERE id = ?')
      .bind(segmentId)
      .first<{ member_count: number }>()
    expect(row?.member_count).toBe(1)
  })
})
