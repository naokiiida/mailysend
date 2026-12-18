import { describe, expect, it } from 'vitest'
import { claimFor, harness, sessionFor } from './harness.ts'

/** The two workspace settings that shape what a recipient sees, end to end. */

async function owner() {
  const h = await harness()
  const cookie = await sessionFor(h, await claimFor(h))
  const patch = (body: unknown) =>
    h.fetch('/v1/workspace/settings', { method: 'PATCH', cookie, body: JSON.stringify(body) })
  const centre = async () =>
    (await (await h.fetch('/v1/preference-centre', { cookie })).json()) as {
      headline: string
      topics: { name: string }[]
    }
  return { h, patch, centre }
}

describe('recipient settings', () => {
  it('default to English and no sender line', async () => {
    const { h } = await owner()
    const cookie = await sessionFor(h, 'usr_TESTOWNER00000000000000')
    const res = await h.fetch('/v1/workspace/settings', { cookie })
    const settings = (await res.json()) as Record<string, unknown>
    expect(settings.recipient_locale).toBe('en')
    expect(settings.sender_identification).toBeNull()
  })

  it('are saved and read back', async () => {
    const { patch } = await owner()
    const res = await patch({ recipient_locale: 'ja', sender_identification: '株式会社サンプル' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.recipient_locale).toBe('ja')
    expect(body.sender_identification).toBe('株式会社サンプル')
  })

  it('refuse a locale the catalog does not have', async () => {
    const { patch } = await owner()
    expect((await patch({ recipient_locale: 'fr' })).status).toBeGreaterThanOrEqual(400)
  })

  it('choose the language of the preference-centre defaults', async () => {
    const { patch, centre } = await owner()
    expect((await centre()).headline).toBe('Choose what you hear about')

    await patch({ recipient_locale: 'ja' })
    const ja = await centre()
    expect(ja.headline).toBe('受け取るメールを選択してください')
    expect(ja.topics.map((topic) => topic.name)).toEqual(['製品のお知らせ', '会社からのお知らせ'])
  })

  it('leave a centre the operator edited alone', async () => {
    const { h, patch } = await owner()
    const cookie = await sessionFor(h, 'usr_TESTOWNER00000000000000')
    await h.fetch('/v1/preference-centre', {
      method: 'PATCH',
      cookie,
      body: JSON.stringify({ headline: 'Our own words' }),
    })
    await patch({ recipient_locale: 'ja' })
    const res = await h.fetch('/v1/preference-centre', { cookie })
    expect(((await res.json()) as { headline: string }).headline).toBe('Our own words')
  })
})
