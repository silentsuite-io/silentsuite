import pages from '../apps/web/app/lib/ios-pages.json' with { type: 'json' }

export function iosPath(relative) {
  if (relative.endsWith('.map')) return false
  const prefix = '_next/static/chunks/app/'
  if (relative.startsWith(prefix)) {
    const route = relative.slice(prefix.length).split('/').slice(0, -1).filter(part => !/^\(.*\)$/.test(part))
    return !route.length || route[0] === '_not-found' || pages.includes('/' + route.join('/') + '/')
  }
  if (relative.startsWith('_next/static/') || relative === '404.html' || relative === 'index.html') return true
  if (/^[\w-]+\.(ico|svg|png)$/.test(relative)) return true
  return /\/index\.(html|txt)$/.test(relative) && pages.includes('/' + relative.slice(0, relative.lastIndexOf('/') + 1))
}
