import { notFound } from 'next/navigation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { AndroidSyncSetup } from './sync-setup'

export default function AndroidSetupPage() {
  if (!isAndroidBundle) notFound()
  return <AndroidSyncSetup />
}
