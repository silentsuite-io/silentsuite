import { create } from 'zustand'
import type { PreparedInvitations } from './prepare'

/**
 * A send step that outlives the event editor. Deleting an event removes it from the calendar
 * before the server answers, which closes its editor; the cancellations for its guests are offered
 * here once the delete is acknowledged.
 */
export interface InvitationFollowUp {
  plan: PreparedInvitations
  hosted: boolean
  device: boolean
  /** The account the change was made in; nothing is shown or sent in another. */
  epoch: number
}

export const useInvitationFollowUp = create<{ current: InvitationFollowUp | null }>(() => ({ current: null }))

export function showInvitationFollowUp(followUp: InvitationFollowUp) {
  useInvitationFollowUp.setState({ current: followUp })
}

export function closeInvitationFollowUp() {
  useInvitationFollowUp.setState({ current: null })
}
