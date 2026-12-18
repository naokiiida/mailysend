import type { Sql } from '@mailysend/platform'

/**
 * The two workspace settings that shape what a *recipient* sees.
 *
 *   recipient_locale        'en' | 'ja' | 'auto' — see `resolveLocale`
 *   sender_identification   free text (sender name, address) shown under the
 *                           unsubscribe link in the default footer
 *
 * Stored in the `settings` key/value table like every other workspace
 * setting, JSON-encoded. A missing or unreadable row means "never configured":
 * English, no sender line — what every deployment did before these existed.
 */
export interface RecipientSettings {
  /** The raw setting; hand it to `resolveLocale`, do not trust it as a Locale. */
  localeSetting: unknown
  senderIdentification: string | null
}

const parse = (raw: string | null | undefined): unknown => {
  if (raw === null || raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export async function readRecipientSettings(
  sql: Pick<Sql, 'prepare'>,
  workspaceId: string,
): Promise<RecipientSettings> {
  const { results } = await sql
    .prepare(
      `SELECT key, value FROM settings
        WHERE workspace_id = ? AND key IN ('recipient_locale', 'sender_identification')`,
    )
    .bind(workspaceId)
    .all<{ key: string; value: string | null }>()

  const stored = new Map(results.map((row) => [row.key, parse(row.value)]))
  const sender = stored.get('sender_identification')
  return {
    localeSetting: stored.get('recipient_locale'),
    senderIdentification: typeof sender === 'string' && sender.trim() ? sender : null,
  }
}
