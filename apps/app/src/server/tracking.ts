import { kvKey, verifyTrackingToken } from '@mailysend/core'
import { classifyHit, trackingEventId } from '@mailysend/events'
import {
  type Locale,
  type MessageKey,
  parseAcceptLanguage,
  resolveLocale,
  t,
} from '@mailysend/templates'
import type { Env } from './env.ts'
import { readRecipientSettings } from './recipient-settings.ts'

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
 * Unsubscribe.
 *
 * Three callers, three behaviours, and the split is the point:
 *
 *   GET   a human who clicked the footer link — or a mail scanner that
 *         prefetched it. Shows a page with a button and changes NOTHING. A GET
 *         that unsubscribed would let every link-checking security gateway
 *         unsubscribe the people it protects before they read the message.
 *   POST  from the button on that page (`confirm=1` in the form body): does
 *         the unsubscribe and shows the "you're unsubscribed" page.
 *   POST  anything else: RFC 8058 one-click, which Gmail and Yahoo send
 *         themselves with `List-Unsubscribe=One-Click`. It must succeed with no
 *         interaction at all — an endpoint that shows a form fails the
 *         requirement it exists for — so it answers 200 with a short text body.
 *
 * The page is written in the workspace's `recipient_locale` (`auto` follows
 * the reader's `Accept-Language`). An invalid token names no workspace, so that
 * page can only follow the browser.
 */
export async function handleUnsubscribe(
  request: Request,
  env: Env,
  token: string,
): Promise<Response> {
  const acceptLanguage = request.headers.get('accept-language')
  const claims = await verifyTrackingToken(env.MS_SECRET, token)
  if (!claims) {
    const locale = parseAcceptLanguage(acceptLanguage) ?? 'en'
    // A person following a broken link gets a page; a machine POSTing (RFC 8058)
    // gets the one plain line it can log.
    if (request.method === 'GET' || request.method === 'HEAD') {
      return htmlResponse(request, unsubscribePage(locale, 'invalid'), 400)
    }
    return new Response(t(locale, 'unsubscribe.invalid'), {
      status: 400,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const { tenancyFor } = await import('./context.ts')
  const settings = await readRecipientSettings(
    tenancyFor(env).db(claims.workspaceId),
    claims.workspaceId,
  )
  const locale = resolveLocale(settings.localeSetting, acceptLanguage)

  if (request.method === 'POST') {
    const browserForm = await isConfirmedFormPost(request)
    await unsubscribe(env, claims.workspaceId, claims.emailId)
    if (browserForm) return htmlResponse(request, unsubscribePage(locale, 'done'))
    return new Response(t(locale, 'unsubscribe.done.text'), {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }

  return htmlResponse(request, unsubscribePage(locale, 'confirm'))
}

/** The button on the confirmation page posts `confirm=1`; RFC 8058 posts do not. */
async function isConfirmedFormPost(request: Request): Promise<boolean> {
  const type = request.headers.get('content-type') ?? ''
  if (!type.includes('application/x-www-form-urlencoded')) return false
  try {
    return new URLSearchParams(await request.text()).get('confirm') === '1'
  } catch {
    return false
  }
}

/** A HEAD gets the same status and headers with no body, and never acts. */
const htmlResponse = (request: Request, body: string, status = 200): Response =>
  new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Never cached, never indexed, never leaked through a Referer: the URL is
      // the credential.
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  })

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

const PAGE_STYLE = `
  :root { color-scheme: light }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#F6F3EC; color:#14120F;
         font:400 16px/1.5 'Instrument Sans', system-ui, -apple-system, sans-serif }
  :lang(ja) body { font-family:'Instrument Sans', system-ui, -apple-system, 'Hiragino Kaku Gothic ProN', 'Hiragino Sans', Meiryo, sans-serif }
  main { max-width:420px; padding:40px 28px; text-align:center; background:#FDFCFA;
         border:1px solid #E2DCD1; border-radius:16px }
  h1 { font-size:24px; font-weight:500; letter-spacing:-0.02em; margin:0 0 10px }
  p { margin:0; color:#56514A }
  form { margin:24px 0 0 }
  button { font:inherit; font-weight:500; color:#FDFCFA; background:#14120F; border:0; border-radius:10px;
           padding:10px 20px; cursor:pointer }
`

/**
 * The page a recipient sees. `confirm` carries the button; `done` is the
 * answer after it. Every string comes from the catalog, and the form posts back
 * to the page's own URL, so there is nothing here to configure.
 */
/**
 * Text-node escaping for catalog strings. The catalog is ours, not user input,
 * so this is defence in depth: `&`, `<` and `>` only — an apostrophe is legal in
 * element text and escaping it would turn "You're" into "You&#x27;re" in the
 * page source for no gain.
 */
const escapeText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function unsubscribePage(locale: Locale, state: 'confirm' | 'done' | 'invalid'): string {
  const key = (name: string) => `unsubscribe.${state}.${name}` as MessageKey
  const text = (name: string) => escapeText(t(locale, key(name)))
  const form =
    state === 'confirm'
      ? `\n  <form method="post"><input type="hidden" name="confirm" value="1">` +
        `<button type="submit">${escapeText(t(locale, 'unsubscribe.confirm.button'))}</button></form>`
      : ''
  return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${text('title')}</title>
<style>${PAGE_STYLE}</style></head>
<body><main>
  <h1>${text('heading')}</h1>
  <p>${text('body')}</p>${form}
</main></body></html>`
}
