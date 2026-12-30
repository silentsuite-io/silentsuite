import { notFound } from 'next/navigation'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { CollectionDetailsPage } from './collection-details'

export default function CollectionPage() {
  if (!isAndroidBundle) notFound()
  return <CollectionDetailsPage />
}
