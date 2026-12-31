import { r2Key } from '@mailysend/core'
import type { Blob, Sql } from '@mailysend/platform'
import { renderHandlebars, renderTemplate } from '@mailysend/templates'

/**
 * What a broadcast says, wherever it is kept.
 *
 * A broadcast's content is either the body stored beside it or a template it
 * names, and three callers have to agree on which: the send endpoint (is there
 * anything to send?), the test send, and the page worker. The worker used to
 * read the stored body only, which for a template broadcast is empty, so it
 * handed the provider a blank message.
 */

export interface RenderedContent {
  subject: string
  html: string | null
  text: string | null
}

export interface BroadcastContent {
  /** `subject` is the broadcast's own, which wins over a template's. */
  render(subject: string | null, data: Record<string, unknown>): Promise<RenderedContent>
}

/**
 * Renders one part for one contact. The template engine is an interpreter over
 * a parse cache keyed by source, so the body is parsed once per isolate, not
 * once per contact. Never throws: a parse failure falls back to the source with
 * mustaches stripped, per the engine's contract.
 */
function renderPart(
  source: string | null | undefined,
  data: Record<string, unknown>,
  asHtml: boolean,
): string | null {
  if (!source) return source ?? null
  return renderHandlebars(source, { data, escape: asHtml }).output
}

/** Null when there is nothing to send. A template takes precedence over a body. */
export async function loadBroadcastContent(
  sql: Sql,
  bucket: Blob,
  workspaceId: string,
  broadcast: { id: string; template_id: string | null },
): Promise<BroadcastContent | null> {
  if (broadcast.template_id) return loadTemplate(sql, workspaceId, broadcast.template_id)

  const object = await bucket.get(r2Key.broadcastBody(workspaceId, broadcast.id))
  if (!object) return null
  const stored = (await object.json()) as {
    subject: string | null
    html: string | null
    text: string | null
  }
  if (!stored.html?.trim() && !stored.text?.trim()) return null

  return {
    render: async (subject, data) => ({
      subject: renderPart(stored.subject ?? subject, data, false) ?? '',
      html: renderPart(stored.html, data, true),
      text: renderPart(stored.text, data, false),
    }),
  }
}

/** The published version at the moment of reading, so a later edit reaches later pages. */
async function loadTemplate(
  sql: Sql,
  workspaceId: string,
  templateId: string,
): Promise<BroadcastContent | null> {
  const version = await sql
    .prepare(
      `SELECT tv.subject, tv.html, tv.text, tv.ast, t.engine
         FROM template_versions tv
         JOIN templates t ON t.id = tv.template_id AND t.workspace_id = tv.workspace_id
        WHERE tv.workspace_id = ? AND tv.template_id = ? AND tv.version = t.current_version`,
    )
    .bind(workspaceId, templateId)
    .first<{
      subject: string | null
      html: string | null
      text: string | null
      ast: string | null
      engine: string
    }>()
  if (!version) return null
  const body = version.engine === 'jsx-ast' ? version.ast : version.html?.trim()
  if (!body && !version.text?.trim()) return null
  const ast = version.ast ? JSON.parse(version.ast) : undefined

  return {
    render: async (subject, data) => {
      const rendered = await renderTemplate({
        engine: version.engine as never,
        subject: subject || version.subject,
        html: version.html,
        text: version.text,
        ast,
        data,
        // The send path derives the text part itself, after it has put the real
        // unsubscribe link in.
        options: { generateText: false },
      })
      return {
        subject: rendered.subject,
        html: rendered.html || null,
        text: rendered.text || null,
      }
    },
  }
}
