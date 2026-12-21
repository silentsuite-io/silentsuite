/**
 * "Use my email app": the invitation file is built on this device and handed to the person's own
 * mail app, so SilentSuite never receives it. Nothing here proves delivery.
 */

export const INVITATION_FILE_NAME = 'invite.ics'

export function invitationFile(ics: string, method: 'REQUEST' | 'CANCEL'): File {
  return new File([ics], INVITATION_FILE_NAME, { type: `text/calendar;charset=utf-8;method=${method}` })
}

/** Mobile browsers that can hand a file to the share sheet (and so to a mail app). */
export function canShareFile(file: File): boolean {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
      && navigator.canShare({ files: [file] })
  } catch {
    return false
  }
}

export async function shareInvitation(file: File): Promise<'shared' | 'cancelled' | 'failed'> {
  try {
    await navigator.share({ files: [file] })
    return 'shared'
  } catch (error) {
    return error instanceof DOMException && error.name === 'AbortError' ? 'cancelled' : 'failed'
  }
}

/** Save the file; the object URL is revoked once the download has started. */
export function downloadInvitation(file: File): void {
  const url = URL.createObjectURL(file)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = INVITATION_FILE_NAME
    link.rel = 'noopener'
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

/**
 * A new message to one guest with a fixed subject. mailto cannot attach files, and no event text
 * goes into the link, so the person attaches the file themselves.
 */
export function composeHref(guest: string, subject: string): string {
  return `mailto:${encodeURIComponent(guest)}?subject=${encodeURIComponent(subject)}`
}
