/** Whether leaving this page now could drop something the person is still writing. */
export function hasOpenEditor(): boolean {
  if (document.querySelector('dialog[open], [role="dialog"], [aria-modal="true"]')) return true
  // Inline task and contact editors save on blur. A native tap can leave them focused.
  const field = document.activeElement
  return field instanceof HTMLElement && (field.matches('input, textarea, select') || field.isContentEditable)
}
