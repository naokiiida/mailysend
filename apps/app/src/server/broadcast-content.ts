import { r2Key } from '@mailysend/core'
import type { Blob, Sql } from '@mailysend/platform'
import { renderHandlebars, renderTemplate } from '@mailysend/templates'
import type { VariantContent } from './broadcast-ab.ts'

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
  /**
   * `subject` is the broadcast's own, which wins over a template's. A variant's
   * subject, and its body where it has one, win over both.
   */
  render(
    subject: string | null,
    data: Record<string, unknown>,
    variant?: VariantContent,
  ): Promise<RenderedContent>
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

const hasBody = (part: { html: string | null; text: string | null }): boolean =>
  Boolean(part.html?.trim() || part.text?.trim())

interface StoredBody {
  subject: string | null
  html: string | null
  text: string | null
}

/** A body held as source: the broadcast's own, a variant's, or both merged. */
function renderBody(
  body: StoredBody,
  subject: string | null,
  data: Record<string, unknown>,
  variant?: VariantContent,
): RenderedContent {
  return {
    subject: renderPart(variant?.subject ?? body.subject ?? subject, data, false) ?? '',
    html: renderPart(variant?.html ?? body.html, data, true),
    text: renderPart(variant?.text ?? body.text, data, false),
  }
}

/**
 * Null when there is nothing to send: no template or stored body, and at least
 * one variant (or the only message) without a body of its own.
 */
export async function loadBroadcastContent(
  sql: Sql,
  bucket: Blob,
  workspaceId: string,
  broadcast: { id: string; template_id: string | null },
  variants: VariantContent[] = [],
): Promise<BroadcastContent | null> {
  const variantsSuffice = variants.length > 0 && variants.every(hasBody)

  if (broadcast.template_id) {
    const template = await loadTemplate(sql, workspaceId, broadcast.template_id)
    if (!template && !variantsSuffice) return null
    return {
      render: async (subject, data, variant) => {
        if (variant && hasBody(variant)) {
          return renderBody({ subject: null, html: null, text: null }, subject, data, variant)
        }
        if (!template) throw new Error(`template ${broadcast.template_id} has no published version`)
        return template.render(variant?.subject ?? subject, data)
      },
    }
  }

  const object = await bucket.get(r2Key.broadcastBody(workspaceId, broadcast.id))
  const stored = object
    ? ((await object.json()) as StoredBody)
    : { subject: null, html: null, text: null }
  if (!hasBody(stored) && !variantsSuffice) return null

  return { render: async (subject, data, variant) => renderBody(stored, subject, data, variant) }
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
