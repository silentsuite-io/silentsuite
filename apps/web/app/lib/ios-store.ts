import pages from './ios-pages.json'

export const isIOSStore = process.env.NEXT_PUBLIC_IOS_STORE === 'true'

export function isIOSPage(path: string): boolean {
  return pages.includes(path.replace(/\/?$/, '/'))
}
