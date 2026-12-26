import { notFound } from 'next/navigation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { AndroidSettingsTopicPage } from './topic-page'

export default function AndroidSettingsPage() {
  if (!isAndroidBundle) notFound()
  return <AndroidSettingsTopicPage />
}
