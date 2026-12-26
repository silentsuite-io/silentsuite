import { z } from 'zod'

// Schemas other modules use while they load. client.ts and those modules import each other in a
// circle through the stores, so these stay here, in a file that imports nothing from the app.
export const identifier = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
export const rights = z.array(z.enum(['read', 'create', 'update', 'delete'])).max(4)
