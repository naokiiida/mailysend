import { signTrackingToken } from '@mailysend/core'
import { beforeEach, describe, expect, it } from 'vitest'
import { handleUnsubscribe } from '../src/server/tracking.ts'
import { type Harness, harness } from './harness.ts'

/**
 * Opening the unsubscribe link unsubscribed the recipient. Link scanners
 * (Microsoft Defender, Proofpoint, Mimecast) fetch every link in a message
 * before the reader sees it, so a GET that acts unsubscribes people who never
 * asked to leave; a Japanese ESP has reported exactly that with Defender. The
 * live test here suppressed three mailboxes the same way.
 *
 * GET now only shows a page with a button; the state changes on POST, which is
 * both that button and the RFC 8058 one-click POST that Gmail and Yahoo send.
 */

let h: Harness
let token: string

beforeEach(async () => {
  h = await harness()
  const now = new Date().toISOString()
  await h.sql
    .prepare(
      `INSERT INTO contacts (id, workspace_id, audience_id, email, unsubscribed, created_at, updated_at)
       VALUES ('con_1', 'ws_default', 'aud_1', 'reader@example.com', 0, ?, ?)`,
    )
    .bind(now, now)
    .run()
  await h.sql
    .prepare(
      `INSERT INTO messages (id, workspace_id, from_address, to_addresses, subject, status, state_rank,
                             contact_id, created_at)
       VALUES ('em_1', 'ws_default', 'hello@acme.dev', '["reader@example.com"]', 'Issue 1', 'delivered', 40,
               'con_1', ?)`,
    )
    .bind(now)
    .run()
  token = await signTrackingToken(h.env.MS_SECRET, {
    emailId: 'em_1',
    workspaceId: 'ws_default',
  } as never)
})

const url = () => `https://mail.acme.dev/u/${token}`

const suppressed = async () =>
  (
    await h.sql
      .prepare(
        `SELECT COUNT(*) AS n FROM suppressions WHERE workspace_id = 'ws_default' AND email = 'reader@example.com'`,
      )
      .first<{ n: number }>()
  )?.n ?? 0

const contactUnsubscribed = async () =>
  (
    await h.sql
      .prepare(`SELECT unsubscribed FROM contacts WHERE id = 'con_1'`)
      .first<{ unsubscribed: number }>()
  )?.unsubscribed

describe('the unsubscribe link', () => {
  it('only asks on GET: nothing is suppressed until the button is pressed', async () => {
    const res = await handleUnsubscribe(new Request(url()), h.env, token)

    expect(res.status).toBe(200)
    const page = await res.text()
    expect(page).toMatch(/<form[^>]*method="post"/i)
    expect(page).toContain('配信停止')
    expect(await suppressed()).toBe(0)
    expect(await contactUnsubscribed()).toBe(0)
    expect(await h.env.SUPPRESSIONS.get('sup:ws_default:reader@example.com')).toBeNull()
  })

  it('unsubscribes on the RFC 8058 one-click POST, with no page in between', async () => {
    const res = await handleUnsubscribe(
      new Request(url(), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }),
      h.env,
      token,
    )

    expect(res.status).toBe(200)
    expect(await suppressed()).toBe(1)
    expect(await contactUnsubscribed()).toBe(1)
  })

  it('unsubscribes when the button on the page is pressed and says so', async () => {
    const res = await handleUnsubscribe(
      new Request(url(), {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'text/html,application/xhtml+xml',
        },
        body: 'confirm=1',
      }),
      h.env,
      token,
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('配信を停止しました')
    expect(await suppressed()).toBe(1)
  })

  it('does not act on HEAD', async () => {
    await handleUnsubscribe(new Request(url(), { method: 'HEAD' }), h.env, token)
    expect(await suppressed()).toBe(0)
  })
})
