import { SesProvider } from '@mailysend/providers'
import { afterEach, describe, expect, it, vi } from 'vitest'

describe('SesProvider.send', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('does not send the return-path domain as FeedbackForwardingEmailAddress', async () => {
    let sent: Record<string, unknown> = {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        sent = JSON.parse(init.body)
        return new Response(JSON.stringify({ MessageId: 'ses-1' }), { status: 200 })
      }),
    )
    const provider = new SesProvider({
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret',
      region: 'ap-northeast-1',
      configurationSetName: 'events',
    })

    const result = await provider.send({
      emailId: 'em_1',
      workspaceId: 'ws_1',
      from: { address: 'test@news.example.com', name: undefined },
      to: [{ address: 'to@example.org', name: undefined }],
      subject: 'hi',
      text: 'hello',
      returnPath: 'cf-bounce.news.example.com',
    } as never)

    expect(result.providerMessageId).toBe('ses-1')
    expect(sent).not.toHaveProperty('FeedbackForwardingEmailAddress')
    expect(sent.ConfigurationSetName).toBe('events')
  })
  it('does not DKIM-sign itself, because SES rewrites the headers it would cover', async () => {
    let raw = ''
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { Content: { Raw: { Data: string } } }
        raw = Buffer.from(body.Content.Raw.Data, 'base64').toString('utf8')
        return new Response(JSON.stringify({ MessageId: 'ses-2' }), { status: 200 })
      }),
    )
    const provider = new SesProvider({
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret',
      region: 'ap-northeast-1',
    })
    const { privateKey } = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )
    const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64')

    await provider.send({
      emailId: 'em_2',
      workspaceId: 'ws_1',
      from: { address: 'test@news.example.com', name: undefined },
      to: [{ address: 'to@example.org', name: undefined }],
      subject: 'hi',
      text: 'hello',
      dkim: { domain: 'news.example.com', selector: 'ms1', privateKey: pkcs8 },
    } as never)

    expect(raw).toContain('Subject:')
    expect(raw).not.toMatch(/^DKIM-Signature:/im)
  })
})
