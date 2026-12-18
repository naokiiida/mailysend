import { signTrackingToken } from '@mailysend/core'
import { describe, expect, it } from 'vitest'
import { runWithEnv } from '../src/server/env.ts'
import { handleUnsubscribe } from '../src/server/tracking.ts'
import { type Harness, harness, verifiedDomain } from './harness.ts'

/**
 * The unsubscribe endpoint has three kinds of caller (a human reading the page,
 * a mail scanner prefetching the link, a mailbox provider doing RFC 8058
 * one-click) and only one of them may change anything without being asked.
 * These tests pin that split, and the language the pages come back in.
 */

const WORKSPACE = 'ws_default'
const EMAIL_ID = 'em_UNSUBPAGE'
const RECIPIENT = 'reader@example.com'

async function setup(settings: Record<string, unknown> = {}) {
  const h = await harness()
  const domainId = await verifiedDomain(h, 'acme.dev')
  await h.sql
    .prepare(
      `INSERT INTO messages
         (id, workspace_id, domain_id, from_address, to_addresses, subject, status, state_rank,
          environment, broadcast_id, created_at)
       VALUES (?, ?, ?, 'team@acme.dev', ?, 'Issue 4', 'sent', 30,
               'live', 'bcs_1', '2026-11-04T09:00:00.000Z')`,
    )
    .bind(EMAIL_ID, WORKSPACE, domainId, JSON.stringify([RECIPIENT]))
    .run()
  for (const [key, value] of Object.entries(settings)) await putSetting(h, key, value)
  const token = await signTrackingToken(h.env.MS_SECRET, {
    emailId: EMAIL_ID,
    workspaceId: WORKSPACE,
  })
  return { h, token, domainId }
}

const putSetting = (h: Harness, key: string, value: unknown) =>
  h.sql
    .prepare(
      `INSERT INTO settings (workspace_id, key, value, updated_at) VALUES (?,?,?,?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
    )
    .bind(WORKSPACE, key, JSON.stringify(value), new Date().toISOString())
    .run()

const call = (h: Harness, token: string, init: RequestInit = {}) =>
  runWithEnv(h.env, { waitUntil: () => {} }, () =>
    handleUnsubscribe(new Request(`https://mail.acme.dev/u/${token}`, init), h.env, token),
  )

const suppressed = async (h: Harness) =>
  (
    await h.sql
      .prepare('SELECT email FROM suppressions WHERE workspace_id = ?')
      .bind(WORKSPACE)
      .all<{ email: string }>()
  ).results.map((r) => r.email)

const form = (body: string): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body,
})

describe('GET shows a page and changes nothing', () => {
  it('renders a confirmation with a button, and does not unsubscribe', async () => {
    const { h, token } = await setup()
    const res = await call(h, token)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('<form method="post">')
    expect(html).toContain('name="confirm" value="1"')
    // The scanner case: fetching the link must not remove anyone.
    expect(await suppressed(h)).toEqual([])
    expect(await h.env.SUPPRESSIONS.get(`suppression:${WORKSPACE}:${RECIPIENT}`)).toBeNull()
  })

  it('HEAD is no more destructive than GET', async () => {
    const { h, token } = await setup()
    await call(h, token, { method: 'HEAD' })
    expect(await suppressed(h)).toEqual([])
  })
})

describe('POST unsubscribes', () => {
  it('RFC 8058 one-click: 200 and a text body, no interaction', async () => {
    const { h, token } = await setup()
    const res = await call(h, token, form('List-Unsubscribe=One-Click'))

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toBe('Unsubscribed.')
    expect(await suppressed(h)).toEqual([RECIPIENT])
  })

  it('the confirmation button: unsubscribes and shows the finished page', async () => {
    const { h, token } = await setup()
    const res = await call(h, token, form('confirm=1'))

    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain("You're unsubscribed")
    expect(await suppressed(h)).toEqual([RECIPIENT])
  })

  it('is idempotent', async () => {
    const { h, token } = await setup()
    await call(h, token, form('confirm=1'))
    const again = await call(h, token, form('confirm=1'))
    expect(again.status).toBe(200)
    expect(await suppressed(h)).toEqual([RECIPIENT])
  })
})

describe('invalid token', () => {
  it('is a 400 in English by default and never touches the database', async () => {
    const { h } = await setup()
    const page = await call(h, 'not-a-token', {})
    expect(page.status).toBe(400)
    expect(await page.text()).toContain('This unsubscribe link is not valid.')
    const post = await call(h, 'not-a-token', form('confirm=1'))
    expect(post.status).toBe(400)
    expect(await post.text()).toBe('This unsubscribe link is not valid.')
    expect(await suppressed(h)).toEqual([])
  })

  it('follows the browser, since it names no workspace', async () => {
    const { h } = await setup()
    const res = await call(h, 'not-a-token', {
      method: 'POST',
      headers: { 'accept-language': 'ja-JP,ja;q=0.9' },
    })
    expect(await res.text()).toBe('この配信停止リンクは無効です。')
  })

  it('shows a person following a broken link a styled page, in their language', async () => {
    const { h } = await setup()
    const res = await call(h, 'not-a-token', { headers: { 'accept-language': 'ja' } })
    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('<html lang="ja">')
    expect(html).toContain('このリンクは使えません')
    expect(html).not.toContain('<form')
  })
})

describe('language', () => {
  it('stays English when the workspace has not chosen, whatever the browser says', async () => {
    const { h, token } = await setup()
    const html = await (await call(h, token, { headers: { 'accept-language': 'ja' } })).text()
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('Unsubscribe from these emails?')
  })

  it('recipient_locale=ja renders the Japanese page and button', async () => {
    const { h, token } = await setup({ recipient_locale: 'ja' })
    const html = await (await call(h, token, { headers: { 'accept-language': 'en' } })).text()
    expect(html).toContain('<html lang="ja">')
    expect(html).toContain('メールの配信を停止しますか？')
    expect(html).toContain('配信を停止する</button>')

    const done = await (await call(h, token, form('confirm=1'))).text()
    expect(done).toContain('配信を停止しました')
  })

  it('the one-click response is Japanese too', async () => {
    const { h, token } = await setup({ recipient_locale: 'ja' })
    expect(await (await call(h, token, form('List-Unsubscribe=One-Click'))).text()).toBe(
      '配信を停止しました。',
    )
  })

  it("recipient_locale=auto follows the reader's Accept-Language", async () => {
    const { h, token } = await setup({ recipient_locale: 'auto' })
    const ja = await (
      await call(h, token, { headers: { 'accept-language': 'ja-JP,en;q=0.5' } })
    ).text()
    const fr = await (await call(h, token, { headers: { 'accept-language': 'fr' } })).text()
    expect(ja).toContain('<html lang="ja">')
    expect(fr).toContain('<html lang="en">')
  })
})

describe('broadcast footer', () => {
  async function sendBroadcast(h: Harness, domainId: string) {
    const sent: { html?: string }[] = []
    h.env.SEND_EMAIL = {
      send: async (message: unknown) => {
        sent.push(message as { html?: string })
        return { messageId: 'cf_test' }
      },
    } as never
    const emailId = 'em_FOOTER_BCS'
    await h.sql
      .prepare(
        `INSERT INTO messages
           (id, workspace_id, domain_id, from_address, to_addresses, subject, status, state_rank,
            environment, broadcast_id, created_at)
         VALUES (?, ?, ?, 'team@acme.dev', '["reader@example.com"]', 'Issue 4',
                 'queued', 10, 'live', 'bcs_1', '2026-11-04T09:00:00.000Z')`,
      )
      .bind(emailId, WORKSPACE, domainId)
      .run()
    const { deliverNow } = await import('../src/server/send/consumer.ts')
    await runWithEnv(h.env, { waitUntil: () => {} }, () =>
      deliverNow(
        {
          kind: 'inline',
          email_id: emailId,
          workspace_id: WORKSPACE,
          envelope: {
            email_id: emailId,
            workspace_id: WORKSPACE,
            environment: 'live',
            request: {
              from: 'team@acme.dev',
              to: ['reader@example.com'],
              subject: 'Issue 4',
              html: '<body><p>Hello</p></body>',
            },
            domain: {
              id: domainId,
              name: 'acme.dev',
              dkim_selector: 'ms1',
              dkim_private_key: null,
              return_path: 'cf-bounce.acme.dev',
              open_tracking: false,
              click_tracking: false,
              unsubscribe_headers: false,
            },
            broadcast_id: 'bcs_1',
            created_at: '2026-11-04T09:00:00.000Z',
          },
        },
        h.env,
      ),
    )
    return sent[0]?.html ?? ''
  }

  it('is English with no sender line until the workspace configures one', async () => {
    const { h, domainId } = await setup()
    const html = await sendBroadcast(h, domainId)
    expect(html).toContain('Unsubscribe</a>')
    expect(html).not.toContain('配信停止')
  })

  it('is Japanese with the sender identification when configured', async () => {
    const { h, domainId } = await setup({
      recipient_locale: 'ja',
      sender_identification: '株式会社サンプル\n東京都千代田区1-1',
    })
    const html = await sendBroadcast(h, domainId)
    expect(html).toContain('配信停止はこちら</a>')
    expect(html).toContain('株式会社サンプル\n東京都千代田区1-1')
  })
})
