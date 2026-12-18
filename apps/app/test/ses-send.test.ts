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
})
