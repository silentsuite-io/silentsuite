import { resolveLocale } from '@/i18n/locale'
import { getMessagesForLocale } from '@/i18n/messages'

/** What a notebook with no readable name is called in the list, in the user's language. It is only shown, never stored in the notebook. */
export function unnamedNotebookName(index: number): string {
  const locale = resolveLocale(typeof document === 'undefined' ? undefined : document.documentElement?.lang)
  const notes = getMessagesForLocale(locale).Notes as Record<string, string>
  return index === 0 ? notes.firstNotebookName! : `${notes.notebookLabel} ${index + 1}`
}
