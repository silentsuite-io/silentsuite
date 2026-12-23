/**
 * At most one unrequested popup per page load, so a user is never asked two things in a row.
 * The free notice comes first, then the What's new notes; both appear as soon as preferences
 * load. The feedback card waits, checks here, and leaves the session to them.
 */
type SessionPopup = 'now-free' | 'release-notes' | 'feedback'

let shown: SessionPopup | null = null

/** Whether another popup than `own` has this page load's slot. */
export function sessionPopupShown(own?: SessionPopup): boolean {
  return shown !== null && shown !== own
}

export function markSessionPopupShown(popup: SessionPopup): void {
  shown ??= popup
}

/** Tests only. */
export function resetSessionPopupForTests(): void {
  shown = null
}
