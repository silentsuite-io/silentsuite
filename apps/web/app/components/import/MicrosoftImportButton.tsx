'use client'

import { useTranslations } from 'next-intl'
import { MICROSOFT_IMPORT_CLIENT_ID } from '@/app/lib/config'
import ProviderImportButton, { type ProviderDescriptor, type ProviderImportButtonProps } from './ProviderImportButton'

/** Where a user removes the permission: personal Microsoft accounts, and work or school accounts. */
export const MICROSOFT_PERSONAL_CONSENT_URL = 'https://account.live.com/consent/Manage'
export const MICROSOFT_WORK_APPS_URL = 'https://myapps.microsoft.com'

const LINK = 'text-emerald-500 hover:text-emerald-400'

/** "Import from Microsoft": hidden unless the build has a Microsoft client ID (see ProviderImportButton). */
export default function MicrosoftImportButton(props: Exclude<ProviderImportButtonProps, { kind: 'tasks' }>) {
  const text = useTranslations('GuidePicker')
  const errors = useTranslations('ImportErrors')
  const provider: ProviderDescriptor = {
    label: 'Microsoft',
    clientId: MICROSOFT_IMPORT_CLIENT_ID ?? '',
    // One popup name per kind: a contacts run started during a calendar sign-in gets its own
    // window rather than the one the superseded run closes. oauth.ts navigates the popup given.
    popupName: `silentsuite-microsoft-import-${props.kind}`,
    popupFeatures: 'popup,width=520,height=680',
    load: async () => {
      const importer = await import('@/app/lib/microsoft-import/importer')
      return { loadCalendars: importer.loadMicrosoftCalendars, loadContacts: importer.loadMicrosoftContacts, cancel: importer.cancelMicrosoftImport }
    },
    knownErrors: ['MicrosoftAuthError', 'GraphApiError', 'MicrosoftImportError'],
    failedMessage: errors('microsoftFailed'),
    notice: text.rich('microsoft', {
      personal: text => <a href={MICROSOFT_PERSONAL_CONSENT_URL} target="_blank" rel="noopener noreferrer" className={LINK}>{text}</a>,
      work: text => <a href={MICROSOFT_WORK_APPS_URL} target="_blank" rel="noopener noreferrer" className={LINK}>{text}</a>,
    }),
  }
  return <ProviderImportButton {...props} provider={provider} />
}
