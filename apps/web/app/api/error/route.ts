import { relayErrorReport } from '@/app/lib/error-relay'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/** Hosted app and website error report relay; see app/lib/error-relay.ts. */
export function POST(request: Request) {
  return relayErrorReport(request)
}
