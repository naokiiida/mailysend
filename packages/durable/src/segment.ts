import { boundarySweep } from '@mailysend/segments'
import { Actor } from './base.ts'

/**
 * Segment recomputation.
 *
 * "Continuously recomputed segments" sounds like it needs a background job that
 * re-evaluates everything. It does not, and cannot: re-evaluating every segment
 * over every contact on a schedule is O(segments × contacts) work that grows
 * with both.
 *
 * Three mechanisms cover it instead:
 *
 *   1. A full compute when the expression is edited. Rare, and bounded.
 *   2. A write-driven delta: contact writes mark a row dirty, and only the
 *      segments that read the changed field are re-evaluated for that contact.
 *   3. The hourly boundary sweep, which is this actor's job.
 *
 * The third exists because of predicates like `last_open_at > now - 30d`. Those
 * flip with *no write at all* — the clock crosses a boundary and yesterday's
 * member silently stops qualifying. The sweep re-evaluates only the contacts
 * whose relevant timestamp fell into the hour that just expired, which is a
 * bounded index range rather than a scan.
 */

export interface SegmentRegistration {
  segmentId: string
  workspaceId: string
  audienceId: string
  /** Which time-relative fields the expression reads, and over what window. */
  timeWindows: { field: string; days: number }[]
}

export class SegmentActor extends Actor {
  async register(registration: SegmentRegistration): Promise<void> {
    await this.storage.put(`seg:${registration.segmentId}`, registration)
    // Only segments with a time-relative predicate need the sweep at all;
    // arming the alarm for the others would be pure waste.
    if (registration.timeWindows.length > 0) {
      const existing = await this.storage.getAlarm()
      if (existing === null) await this.storage.setAlarm(nextHourBoundary())
    }
  }

  async unregister(segmentId: string): Promise<void> {
    await this.storage.delete(`seg:${segmentId}`)
  }

  async list(): Promise<SegmentRegistration[]> {
    return [...(await this.storage.list<SegmentRegistration>({ prefix: 'seg:' })).values()]
  }

  async alarm(): Promise<void> {
    const registrations = await this.list()
    if (registrations.length === 0) return

    const now = Date.now()
    // The hour that just ended. Anything whose qualifying timestamp sits inside
    // it is exactly the set whose membership can have changed since the last
    // sweep — nothing outside it needs to be looked at.
    const expiredHourEnd = new Date(Math.floor(now / 3600_000) * 3600_000)
    const expiredHourStart = new Date(expiredHourEnd.getTime() - 3600_000)

    for (const registration of registrations) {
      if (registration.timeWindows.length === 0) continue
      try {
        await this.sweep(registration, expiredHourStart, expiredHourEnd)
      } catch (err) {
        // One broken segment must not stop the others, or the re-arm below.
        console.error(`[segment] sweep failed for ${registration.segmentId}`, err)
      }
    }

    await this.storage.setAlarm(nextHourBoundary())
  }

  /**
   * Re-checks one segment against the hour that just ended, through `DB` (a
   * real binding on both runtimes). `boundarySweep` inverts each window into an
   * indexed timestamp range, so only contacts whose membership can have flipped
   * are re-evaluated, and removes the ones that no longer match.
   */
  private async sweep(
    registration: SegmentRegistration,
    hourStart: Date,
    hourEnd: Date,
  ): Promise<void> {
    const db = this.env.DB
    // The registration does not carry the expression; the row is the source of
    // truth, so an edit is picked up without re-registering.
    const row = (await db
      .prepare('SELECT expression FROM segments WHERE id = ? AND workspace_id = ?')
      .bind(registration.segmentId, registration.workspaceId)
      .first()) as { expression: string } | null
    if (!row) {
      // Deleted out from under us; stop sweeping it.
      await this.unregister(registration.segmentId)
      return
    }

    const result = await boundarySweep(
      db,
      registration.workspaceId,
      {
        id: registration.segmentId,
        audienceId: registration.audienceId,
        expression: row.expression,
      },
      hourStart,
      hourEnd,
    )
    if (result.added + result.removed === 0) return

    await db
      .prepare(
        `UPDATE segments
            SET member_count = (SELECT COUNT(*) FROM segment_members WHERE workspace_id = ?1 AND segment_id = ?2)
          WHERE id = ?2 AND workspace_id = ?1`,
      )
      .bind(registration.workspaceId, registration.segmentId)
      .run()
  }
}

/** A minute past the hour, so the sweep never races the boundary it is chasing. */
const nextHourBoundary = (): number => Math.ceil(Date.now() / 3600_000) * 3600_000 + 60_000
