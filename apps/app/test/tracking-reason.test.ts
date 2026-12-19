import { kvKey, signTrackingToken } from '@mailysend/core'
import { beforeEach, describe, expect, it } from 'vitest'
import { handleClick, handleOpen } from '../src/server/tracking.ts'
import { type Harness, harness } from './harness.ts'

/**
 * An open or click stored only its class, so a row said `mpp` or `human`
 * without saying which rule decided it. To check the Apple rules against real
 * devices we need the rule on the row: the classifier's reason goes into the
 * event's `diagnostic`. No IP address is stored.
 */

let h: Harness
let sent: Array<{ events: Array<Record<string, unknown>> }>

beforeEach(async () => {
  h = await harness()
  sent = []
  h.env.EVENTS_QUEUE = {
    send: async (body: unknown) => {
      sent.push(body as never)
    },
  } as never
})

const token = (linkId?: string) =>
  signTrackingToken(h.env.MS_SECRET, {
    emailId: 'em_1',
    workspaceId: 'ws_default',
    ...(linkId ? { linkId } : {}),
  } as never)

const APPLE_MPP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Apple-Mail'
const BROWSER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

describe('the classifier reason is stored with the event', () => {
  it('an open carries the reason that decided its class', async () => {
    await handleOpen(
      new Request(`https://mail.acme.dev/o/${await token()}.gif`, {
        headers: { 'user-agent': APPLE_MPP, 'cf-connecting-ip': '17.0.0.1' },
      }),
      h.env,
      `${await token()}.gif`,
    )
    const event = sent[0]?.events[0]
    expect(event?.audience_class).toBe('mpp')
    expect(event?.diagnostic).toBe('Apple Mail Privacy Protection')
    expect(JSON.stringify(event)).not.toContain('17.0.0.1')
  })

  it('stores the hit IP only while MS_DEBUG_TRACKING_IP is on', async () => {
    h.env.MS_DEBUG_TRACKING_IP = '1'
    await handleOpen(
      new Request(`https://mail.acme.dev/o/${await token()}.gif`, {
        headers: { 'user-agent': 'Mozilla/5.0', 'cf-connecting-ip': '17.58.0.1' },
      }),
      h.env,
      `${await token()}.gif`,
    )
    expect(sent[0]?.events[0]?.ip).toBe('17.58.0.1')
  })

  it('puts a bare Mozilla/5.0 open in the Apple bucket, not human', async () => {
    await handleOpen(
      new Request(`https://mail.acme.dev/o/${await token()}.gif`, {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      h.env,
      `${await token()}.gif`,
    )
    const event = sent[0]?.events[0]
    expect(event?.audience_class).toBe('mpp')
    expect(event?.diagnostic).toBe('Apple Mail: bare Mozilla/5.0, may be automatic')
  })

  it('a click carries the reason too', async () => {
    await h.env.CACHE.put(kvKey.link('ws_default', 'link_1'), 'https://acme.dev/post')
    const t = await token('link_1')
    const res = await handleClick(
      new Request(`https://mail.acme.dev/c/${t}`, {
        headers: { 'user-agent': BROWSER, 'cf-connecting-ip': '203.0.113.9' },
      }),
      h.env,
      t,
    )
    expect(res.status).toBe(302)
    const event = sent[0]?.events[0]
    expect(event?.audience_class).toBe('human')
    expect(event?.diagnostic).toBe('no bot signal')
    expect(JSON.stringify(event)).not.toContain('203.0.113.9')
  })
})
