import { kvKey, verifyTrackingToken } from '@mailysend/core'
import { classifyHit, trackingEventId } from '@mailysend/events'
import type { Env } from './env.ts'

/**
 * Open, click and one-click-unsubscribe endpoints.
 *
 * These are also served by `apps/track`, a Worker with no database binding at
 * all — that is why the token is self-validating. A forged pixel is rejected
 * here with zero lookups, which is what keeps the tracking path a ~15 KB
 * bundle and an invisible cold start.
 */

/** 1×1 transparent GIF. Smaller than a PNG and universally rendered. */
const PIXEL = Uint8Array.from(
  atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
  (c) => c.charCodeAt(0),
)

const pixelResponse = () =>
  new Response(PIXEL, {
    headers: {
      'content-type': 'image/gif',
      // Never cached: a cached pixel is an open we never see.
      'cache-control': 'no-store, no-cache, must-revalidate, private',
      pragma: 'no-cache',
    },
  })

/** The requester IP, only while MS_DEBUG_TRACKING_IP is on (see env.ts). */
const debugIp = (request: Request, env: Env): { ip?: string } => {
  const ip = request.headers.get('cf-connecting-ip')
  return env.MS_DEBUG_TRACKING_IP === '1' && ip ? { ip: ip.slice(0, 45) } : {}
}

export async function handleOpen(request: Request, env: Env, token: string): Promise<Response> {
  const claims = await verifyTrackingToken(env.MS_SECRET, token.replace(/\.gif$/, ''))
  // A forged or tampered token gets the pixel anyway. Returning a 403 would
  // tell a probe which ids are real, and the recipient would see a broken image.
  if (!claims) return pixelResponse()

  const hit = classifyHit({
    userAgent: request.headers.get('user-agent') ?? '',
    ip: request.headers.get('cf-connecting-ip') ?? '',
    method: request.method,
    ...(request.headers.get('cf-ipcountry')
      ? { country: request.headers.get('cf-ipcountry')! }
      : {}),
  })

  await env.EVENTS_QUEUE.send({
    source: 'normalized',
    events: [
      {
        event_id: await trackingEventId({
          emailId: claims.emailId,
          type: 'opened',
          recipient: String(claims.r ?? 0),
          occurredAt: new Date(),
        }),
        workspace_id: claims.workspaceId,
        email_id: claims.emailId,
        type: 'opened' as const,
        recipient: String(claims.r ?? 0),
        occurred_at: new Date().toISOString(),
        provider: 'internal' as const,
        provider_message_id: null,
        audience_class: hit.class,
        diagnostic: hit.reason,
        ...debugIp(request, env),
        user_agent: (request.headers.get('user-agent') ?? '').slice(0, 512),
      },
    ],
  })

  return pixelResponse()
}

export async function handleClick(request: Request, env: Env, token: string): Promise<Response> {
  const claims = await verifyTrackingToken(env.MS_SECRET, token)
  if (!claims?.linkId) return Response.redirect(env.MS_PUBLIC_URL, 302)

  const destination = await env.CACHE.get(kvKey.link(claims.workspaceId, claims.linkId))
  // Without a destination there is nothing safe to redirect to. Sending the
  // reader to the marketing site is better than an error page and better than
  // honouring a query parameter, which would make this an open redirect.
  if (!destination) return Response.redirect(env.MS_PUBLIC_URL, 302)

  const hit = classifyHit({
    userAgent: request.headers.get('user-agent') ?? '',
    ip: request.headers.get('cf-connecting-ip') ?? '',
    method: request.method,
  })

  await env.EVENTS_QUEUE.send({
    source: 'normalized',
    events: [
      {
        event_id: await trackingEventId({
          emailId: claims.emailId,
          type: 'clicked',
          recipient: String(claims.r ?? 0),
          linkId: claims.linkId,
          occurredAt: new Date(),
        }),
        workspace_id: claims.workspaceId,
        email_id: claims.emailId,
        type: 'clicked' as const,
        recipient: String(claims.r ?? 0),
        occurred_at: new Date().toISOString(),
        provider: 'internal' as const,
        provider_message_id: null,
        audience_class: hit.class,
        diagnostic: hit.reason,
        ...debugIp(request, env),
        link_url: destination.slice(0, 2048),
        user_agent: (request.headers.get('user-agent') ?? '').slice(0, 512),
      },
    ],
  })

  return Response.redirect(destination, 302)
}

/**
 * One-click unsubscribe.
 *
 * `POST` is the RFC 8058 path that Gmail and Yahoo call directly, and must
 * succeed without any user interaction. `GET` is a person (or a link scanner)
 * opening the footer link: it only shows a page whose button POSTs back here.
 * It must not act, because Defender-style scanners open every link in a
 * message before the reader does, and an acting GET unsubscribed people who
 * never asked. HEAD never acts either.
 */
export async function handleUnsubscribe(
  request: Request,
  env: Env,
  token: string,
): Promise<Response> {
  const claims = await verifyTrackingToken(env.MS_SECRET, token)
  if (!claims) return new Response('This unsubscribe link is not valid.', { status: 400 })

  if (request.method === 'POST') {
    await unsubscribe(env, claims.workspaceId, claims.emailId)
    // The page's button asks for HTML; a mailbox provider's one-click POST
    // does not, and wants nothing but a 200.
    if ((request.headers.get('accept') ?? '').includes('text/html')) {
      return new Response(DONE_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    return new Response('Unsubscribed.', { status: 200, headers: { 'content-type': 'text/plain' } })
  }

  return new Response(request.method === 'HEAD' ? null : CONFIRM_PAGE, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  })
}

async function unsubscribe(env: Env, workspaceId: string, emailId: string): Promise<void> {
  const { tenancyFor } = await import('./context.ts')
  const { normalizeForSuppression } = await import('@mailysend/core')
  const sql = tenancyFor(env).db(workspaceId)

  const message = await sql
    .prepare('SELECT to_addresses, contact_id FROM messages WHERE id = ? AND workspace_id = ?')
    .bind(emailId, workspaceId)
    .first<{ to_addresses: string; contact_id: string | null }>()
  if (!message) return

  const now = new Date().toISOString()
  for (const address of JSON.parse(message.to_addresses) as string[]) {
    const normalized = normalizeForSuppression(address)
    await sql
      .prepare(
        `INSERT INTO suppressions (workspace_id, email, original_email, reason, source, created_at)
         VALUES (?,?,?,'unsubscribe','one_click',?)
         ON CONFLICT (workspace_id, email) DO NOTHING`,
      )
      .bind(workspaceId, normalized, address, now)
      .run()
    await env.SUPPRESSIONS.put(
      kvKey.suppression(workspaceId, normalized),
      JSON.stringify({ reason: 'unsubscribe', at: now }),
    )
  }

  // The message's own record of it: broadcast stats count unsubscribes from
  // these rows, and the email's timeline shows it. One row per message, so a
  // second click (or a client that both POSTs and opens the link) counts once.
  const recipient = (JSON.parse(message.to_addresses) as string[])[0] ?? ''
  await sql
    .prepare(
      `INSERT OR IGNORE INTO message_events (event_id, workspace_id, message_id, type, recipient, occurred_at, created_at)
       VALUES (?, ?, ?, 'unsubscribed', ?, ?, ?)`,
    )
    .bind(`unsubscribed:${emailId}`, workspaceId, emailId, recipient, now, now)
    .run()

  if (message.contact_id) {
    await sql
      .prepare(
        'UPDATE contacts SET unsubscribed = 1, unsubscribed_at = ? WHERE workspace_id = ? AND id = ?',
      )
      .bind(now, workspaceId, message.contact_id)
      .run()
  }
}

const page = (title: string, body: string): string => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
  :root { color-scheme: light }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#F6F3EC; color:#14120F;
         font:400 16px/1.6 'Instrument Sans', system-ui, -apple-system, 'Hiragino Sans', 'Noto Sans JP', sans-serif }
  main { max-width:440px; padding:40px 28px; text-align:center; background:#FDFCFA;
         border:1px solid #E2DCD1; border-radius:16px }
  h1 { font-size:22px; font-weight:600; margin:0 0 10px }
  p { margin:0 0 8px; color:#56514A }
  p.en { font-size:14px }
  button { margin-top:18px; padding:12px 28px; font:inherit; font-weight:600; color:#FDFCFA;
           background:#14120F; border:0; border-radius:10px; cursor:pointer }
</style></head>
<body><main>${body}</main></body></html>`

// The form posts back to this same URL; action is left empty so it works on
// whichever host served the link.
const CONFIRM_PAGE = page(
  '配信停止 / Unsubscribe',
  `
  <h1>配信停止の確認</h1>
  <p>下のボタンを押すと、この送信者からのメール配信を停止します。</p>
  <p class="en">Press the button to stop receiving email from this sender.</p>
  <form method="post" action="">
    <input type="hidden" name="confirm" value="1">
    <button type="submit">配信を停止する / Unsubscribe</button>
  </form>`,
)

const DONE_PAGE = page(
  '配信を停止しました / Unsubscribed',
  `
  <h1>配信を停止しました</h1>
  <p>今後、この送信者からのメールは届きません。送信待ちのものが止まるまで数分かかることがあります。</p>
  <p class="en">You won't receive further messages from this sender. Anything already queued can take a few minutes to stop.</p>`,
)
