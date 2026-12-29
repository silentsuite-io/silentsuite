import { createHash } from 'node:crypto'
import { getLocale, getTranslations } from 'next-intl/server'
import { GOOGLE_MESSAGE_TYPE } from '@/app/lib/cloud-backup/google'

// Google sends its window here. A plain document, so no app code or error reporter ever sees the address.
// It clears the address first, then hands the answer to the page that opened it, only if that is ours.
const returnGrant = `
const answer = new URLSearchParams(location.hash.slice(1) || location.search);
history.replaceState(null, '', location.pathname);
if (window.opener) window.opener.postMessage({
  type: '${GOOGLE_MESSAGE_TYPE}', state: answer.get('state'), code: answer.get('code'), error: answer.get('error'),
}, location.origin);
window.close();
`
const scriptHash = createHash('sha256').update(returnGrant).digest('base64')

export async function GET() {
  const t = await getTranslations('CloudBackup')
  return new Response(`<!doctype html><html lang="${await getLocale()}"><meta charset="utf-8"><title>SilentSuite</title><script>${returnGrant}</script><p>${t('closeWindow')}</p></html>`, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  })
}
