import { describe, expect, it } from 'vitest'
import { claimFor, harness, sessionFor, verifiedDomain } from './harness.ts'

/**
 * An href in HTML source writes `&` as `&amp;`. The click redirect stored that
 * source text, so the destination got parameters named `amp;b`.
 */
describe('click tracking', () => {
  it('stores the destination a browser would have followed', async () => {
    const h = await harness()
    const domainId = await verifiedDomain(h, 'acme.dev')
    await h.sql.prepare('UPDATE domains SET click_tracking = 1 WHERE id = ?').bind(domainId).run()
    const cookie = await sessionFor(h, await claimFor(h))
    const sent: { html: string }[] = []
    h.env.SEND_EMAIL = {
      send: async (message: unknown) => {
        sent.push(message as { html: string })
        return { messageId: 'cf_test' }
      },
    } as never

    const res = await h.fetch('/v1/mail/send', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        from: 'team@acme.dev',
        to: ['someone@example.com'],
        subject: 'Links',
        html:
          '<a href="https://example.com/p?a=1&amp;b=2">one</a>' +
          '<a href="https://example.com/q?x=1&#38;y=2">two</a>' +
          '<a href="https://example.com/r?m=1&n=2">three</a>',
      }),
    })
    expect(res.status).toBe(200)

    const links = await h.env.CACHE.list({ prefix: 'lnk:' })
    // The harness KV lists every key whatever the prefix.
    const names = links.keys.map(({ name }) => name).filter((name) => name.startsWith('lnk:'))
    const destinations = await Promise.all(names.map((name) => h.env.CACHE.get(name)))
    expect(destinations.sort()).toEqual([
      'https://example.com/p?a=1&b=2',
      'https://example.com/q?x=1&y=2',
      'https://example.com/r?m=1&n=2',
    ])
    // Every link was still rewritten to the tracker.
    expect(sent[0]?.html).not.toContain('https://example.com/')
  })
})
