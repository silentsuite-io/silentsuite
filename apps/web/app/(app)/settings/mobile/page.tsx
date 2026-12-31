'use client'

import { useTranslations } from 'next-intl'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { ExternalLink, Monitor } from 'lucide-react'
import Image from 'next/image'
import Link from 'next/link'
import { QRCodeSVG } from 'qrcode.react'

const INSTALL_DOCS_URL = 'https://docs.silentsuite.io/user-guide/apps/android'
const GOOGLE_PLAY_URL = 'https://play.google.com/store/apps/details?id=io.silentsuite.android'
const FDROID_URL = 'https://f-droid.org/packages/io.silentsuite.android'
const ZAPSTORE_URL = 'https://zapstore.dev/apps/io.silentsuite.android'
const RELEASES_URL = 'https://github.com/silentsuite-io/silentsuite/releases/latest'

const activeChannels = [
  {
    name: 'Google Play',
    detail: 'play',
    href: GOOGLE_PLAY_URL,
    logo: '/channel-icons/google-play.svg',
  },
  {
    name: 'Zapstore',
    detail: 'zapstore',
    href: ZAPSTORE_URL,
    logo: '/channel-icons/zapstore.png',
  },
  {
    name: 'Obtainium',
    detail: 'obtainium',
    href: INSTALL_DOCS_URL,
    logo: '/channel-icons/obtainium.svg',
  },
  {
    name: 'F-Droid',
    detail: 'fdroid',
    href: FDROID_URL,
    logo: '/channel-icons/fdroid.png',
  },
] as const

const channelCardClass = 'flex min-h-28 items-center gap-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4'

export default function MobileSettingsPage() {
  const t = useTranslations('MobilePage')
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">
          {t('title')}
        </h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          {t('intro')}
        </p>
      </div>

      <div
        data-android-managed-channels
        className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(15rem,0.9fr)] xl:grid-rows-2 xl:items-stretch"
      >
        {activeChannels.map(({ name, detail, href, logo }) => (
          <a
            key={name}
            data-android-channel={name}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={`${channelCardClass} group transition-colors hover:border-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:hover:border-emerald-300 dark:focus-visible:ring-emerald-300`}
          >
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[rgb(var(--border))] bg-white p-2">
              <Image
                src={logo}
                alt=""
                aria-hidden="true"
                width={28}
                height={28}
                unoptimized={logo.endsWith('.png')}
                className="h-7 w-7 object-contain"
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-[rgb(var(--foreground))]">{name}</span>
              <span className="mt-1 block text-xs leading-relaxed text-[rgb(var(--muted))]">{t(detail)}</span>
            </span>
            <ExternalLink className="h-4 w-4 shrink-0 text-[rgb(var(--muted))] group-hover:text-emerald-700 dark:group-hover:text-emerald-300" aria-hidden="true" />
          </a>
        ))}

        <div
          data-android-download-qr
          className="hidden xl:col-start-3 xl:row-start-1 xl:row-span-2 xl:flex"
        >
          <DesktopBrowserLink
            href={INSTALL_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={`${channelCardClass} w-full flex-col justify-center text-center transition-colors hover:border-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:hover:border-emerald-300 dark:focus-visible:ring-emerald-300`}
            aria-label={t('open')}
          >
            <span className="flex h-40 w-40 shrink-0 items-center justify-center rounded-lg border border-[rgb(var(--border))] bg-white p-[7px]">
              <QRCodeSVG
                value={INSTALL_DOCS_URL}
                size={144}
                level="M"
                marginSize={0}
                aria-label={t('qr')}
              />
            </span>
            <span className="min-w-0 text-center">
              <span className="block text-sm font-semibold text-[rgb(var(--foreground))]">{t('elsewhere')}</span>
              <span className="mt-1 block text-xs leading-relaxed text-[rgb(var(--muted))]">{t('scan')}</span>
            </span>
          </DesktopBrowserLink>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-sm text-[rgb(var(--muted))]">
        <span>{t('apk')}</span>
        <a
          href={RELEASES_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="group inline-flex items-center gap-2 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-2 font-medium text-[rgb(var(--foreground))] transition-colors hover:border-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 dark:hover:border-emerald-300 dark:focus-visible:ring-emerald-300"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-md border border-[rgb(var(--border))] bg-white p-1">
            <Image src="/channel-icons/github.svg" alt="" aria-hidden="true" width={20} height={20} className="h-5 w-5 object-contain" />
          </span>
          {t('direct')}
          <ExternalLink className="h-3.5 w-3.5 text-[rgb(var(--muted))] group-hover:text-emerald-700 dark:group-hover:text-emerald-300" aria-hidden="true" />
        </a>
        <DesktopBrowserLink
          href={INSTALL_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="whitespace-nowrap text-[rgb(var(--foreground))] hover:underline"
        >
          {t('help')}
        </DesktopBrowserLink>
      </div>

      {/* Supported platforms */}
      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 space-y-3">
        <p className="text-sm font-medium text-[rgb(var(--foreground))]">{t('platforms')}</p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-3 text-center">
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">Android</p>
            <p className="text-xs font-medium text-success-700 dark:text-success-300">{t('now')}</p>
          </div>
          <div className="rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-3 text-left space-y-1">
            <p className="text-sm font-medium text-[rgb(var(--foreground))] text-center">iOS</p>
            <p className="text-xs font-medium text-amber-700 text-center dark:text-amber-300">{t('planned')}</p>
            <p className="pt-1 text-center text-xs text-[rgb(var(--muted))]">{t('ios')}</p>
          </div>
        </div>
      </div>

      {/* Footer note pointing at desktop integration */}
      <p className="text-xs text-[rgb(var(--muted))] text-center">
        <Monitor className="inline h-3 w-3 mr-1 -mt-0.5" />
        {t.rich('desktop', {
          link: (text) => <Link href="/settings/desktop" className="text-[rgb(var(--primary-text))] hover:underline">{text}</Link>,
        })}
      </p>
    </div>
  )
}
