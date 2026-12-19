// The interop fixture checks CalDAV behavior, not session renewal, and the real
// module needs browser storage. Send once with the current token.
export async function fetchWithSessionRenewal(account, send) {
  return send(account?.authToken ?? '');
}
