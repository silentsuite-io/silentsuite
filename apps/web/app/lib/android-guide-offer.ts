import { isCurrentAccountEpoch } from './account-epoch'

// One native handoff, scoped to this WebView and signup. Never restore it from storage.
let pending: number | undefined

export function acceptGuideOffer(epoch: number) {
  if (!isCurrentAccountEpoch(epoch) || pending === epoch) return false
  pending = epoch
  return true
}

export function takeGuideOffer(epoch: number) {
  const available = pending === epoch && isCurrentAccountEpoch(epoch)
  pending = undefined
  return available
}
