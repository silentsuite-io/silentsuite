'use client'

import { useId } from 'react'
import type { HolidayCountry } from '@/app/lib/public-holidays'

function starPoints(cx: number, cy: number, outer: number, inner = outer * 0.45) {
  return Array.from({ length: 10 }, (_, index) => {
    const radius = index % 2 === 0 ? outer : inner
    const angle = -Math.PI / 2 + (index * Math.PI) / 5
    return `${(cx + radius * Math.cos(angle)).toFixed(2)},${(cy + radius * Math.sin(angle)).toFixed(2)}`
  }).join(' ')
}

function Star({ cx, cy, r, fill = 'white' }: { cx: number; cy: number; r: number; fill?: string }) {
  return <polygon fill={fill} points={starPoints(cx, cy, r)} />
}

function UnionJack({ clipId, x = 0, y = 0, width = 60, height = 40 }: {
  clipId: string
  x?: number
  y?: number
  width?: number
  height?: number
}) {
  const sx = width / 60
  const sy = height / 40
  return (
    <g transform={`translate(${x} ${y}) scale(${sx} ${sy})`}>
      <clipPath id={clipId}><path d="M0 0h60v40H0z" /></clipPath>
      <g clipPath={`url(#${clipId})`}>
        <path fill="#012169" d="M0 0h60v40H0z" />
        <path stroke="white" strokeWidth="8" d="m0 0 60 40M60 0 0 40" />
        <path stroke="#C8102E" strokeWidth="2.7" d="m0 0 20 13.3M60 40 40 26.7M60 0 40 13.3M0 40l20-13.3" />
        <path stroke="white" strokeWidth="13.3" d="M30 0v40M0 20h60" />
        <path stroke="#C8102E" strokeWidth="8" d="M30 0v40M0 20h60" />
      </g>
    </g>
  )
}

function HorizontalStripes({ colors }: { colors: string[] }) {
  const height = 40 / colors.length
  return <>{colors.map((color, index) => <path key={`${color}-${index}`} fill={color} d={`M0 ${index * height}h60v${height}H0z`} />)}</>
}

function VerticalStripes({ colors, widths }: { colors: string[]; widths?: number[] }) {
  let x = 0
  return <>{colors.map((color, index) => {
    const width = widths?.[index] ?? 60 / colors.length
    const path = <path key={`${color}-${index}`} fill={color} d={`M${x} 0h${width}v40H${x}z`} />
    x += width
    return path
  })}</>
}

function NordicCross({ background, cross, outline }: { background: string; cross: string; outline?: string }) {
  return (
    <>
      <path fill={background} d="M0 0h60v40H0z" />
      {outline && <path stroke={outline} strokeWidth="10" d="M18 0v40M0 20h60" />}
      <path stroke={cross} strokeWidth={outline ? 5 : 8} d="M18 0v40M0 20h60" />
    </>
  )
}

function FlagArtwork({ code, clipId }: { code: HolidayCountry; clipId: string }) {
  switch (code) {
    case 'AT': return <HorizontalStripes colors={['#ED2939', 'white', '#ED2939']} />
    case 'AU': return (
      <>
        <path fill="#00247D" d="M0 0h60v40H0z" />
        <UnionJack clipId={clipId} width={30} height={20} />
        <Star cx={15} cy={30} r={4.6} />
        <Star cx={45} cy={7} r={2.5} /><Star cx={45} cy={31} r={2.5} />
        <Star cx={39} cy={16} r={2.3} /><Star cx={51} cy={16} r={2.3} /><Star cx={48.5} cy={23} r={1.7} />
      </>
    )
    case 'BE': return <VerticalStripes colors={['#000', '#FDDA24', '#EF3340']} />
    case 'CA': return (
      <>
        <path fill="white" d="M0 0h60v40H0z" />
        <path fill="#FF0000" d="M0 0h15v40H0zM45 0h15v40H45z" />
        <path fill="#FF0000" d="m30 5 2.5 6.2 4.8-3.7-1.2 6 6.1-1.7-3.5 5.1 5.6 1-5.8 3.6 3 4.3-6.2-1.4.8 6.2-3.6-2.7V35h-4V27.9l-3.6 2.7.8-6.2-6.2 1.4 3-4.3-5.8-3.6 5.6-1-3.5-5.1 6.1 1.7-1.2-6 4.8 3.7z" />
      </>
    )
    case 'CH': return (
      <>
        <path fill="#DA291C" d="M10 0h40v40H10z" />
        <path fill="white" d="M26 8h8v10h10v8H34v10h-8V26H16v-8h10z" />
      </>
    )
    case 'CZ': return (
      <>
        <HorizontalStripes colors={['white', '#D7141A']} />
        <path fill="#11457E" d="M0 0l30 20L0 40z" />
      </>
    )
    case 'DE': return <HorizontalStripes colors={['#000', '#DD0000', '#FFCE00']} />
    case 'DK': return <NordicCross background="#C8102E" cross="white" />
    case 'ES': return (
      <>
        <path fill="#AA151B" d="M0 0h60v10H0zM0 30h60v10H0z" />
        <path fill="#F1BF00" d="M0 10h60v20H0z" />
        <g transform="translate(13 13)">
          <path fill="#AA151B" d="M0 0h9v11c0 3-4.5 5-4.5 5S0 14 0 11z" />
          <path fill="#F1BF00" d="M1.2 1.2h3v6H1.2zM4.8 1.2h3v6h-3zM1.2 7.8h6.6v3H1.2z" />
          <path fill="#AA151B" d="M0-2h2v2H0zM3.5-2h2v2h-2zM7-2h2v2H7z" />
        </g>
      </>
    )
    case 'FI': return <NordicCross background="white" cross="#002F6C" />
    case 'FR': return <VerticalStripes colors={['#0055A4', 'white', '#EF4135']} />
    case 'GB': return <UnionJack clipId={clipId} />
    case 'GR': return (
      <>
        <HorizontalStripes colors={['#0D5EAF', 'white', '#0D5EAF', 'white', '#0D5EAF', 'white', '#0D5EAF', 'white', '#0D5EAF']} />
        <path fill="#0D5EAF" d="M0 0h22.2v22.2H0z" />
        <path stroke="white" strokeWidth="4.4" d="M11.1 0v22.2M0 11.1h22.2" />
      </>
    )
    case 'HU': return <HorizontalStripes colors={['#CE2939', 'white', '#477050']} />
    case 'IE': return <VerticalStripes colors={['#169B62', 'white', '#FF883E']} />
    case 'IT': return <VerticalStripes colors={['#009246', 'white', '#CE2B37']} />
    case 'JP': return (
      <>
        <path fill="white" d="M0 0h60v40H0z" />
        <circle cx="30" cy="20" r="10" fill="#BC002D" />
      </>
    )
    case 'NL': return <HorizontalStripes colors={['#AE1C28', 'white', '#21468B']} />
    case 'NO': return <NordicCross background="#BA0C2F" cross="#00205B" outline="white" />
    case 'NZ': return (
      <>
        <path fill="#00247D" d="M0 0h60v40H0z" />
        <UnionJack clipId={clipId} width={30} height={20} />
        <Star cx={45} cy={7} r={2.8} fill="#CC142B" /><Star cx={45} cy={31} r={2.8} fill="#CC142B" />
        <Star cx={39} cy={16} r={2.5} fill="#CC142B" /><Star cx={51} cy={16} r={2.5} fill="#CC142B" />
      </>
    )
    case 'PL': return <HorizontalStripes colors={['white', '#DC143C']} />
    case 'PT': return (
      <>
        <VerticalStripes colors={['#046A38', '#DA291C']} widths={[24, 36]} />
        <circle cx="24" cy="20" r="8" fill="#FFE900" />
        <path fill="#DA291C" d="M20.5 14h7v8c0 2.6-3.5 4.4-3.5 4.4S20.5 24.6 20.5 22z" />
        <path fill="white" d="M22.2 15.8h3.6v5.4h-3.6z" />
        <circle cx="24" cy="18.5" r="1.2" fill="#00247D" />
      </>
    )
    case 'SE': return <NordicCross background="#006AA7" cross="#FECC00" />
    case 'US': return (
      <>
        <path fill="white" d="M0 0h60v40H0z" />
        {Array.from({ length: 7 }, (_, index) => (
          <path key={index} fill="#B22234" d={`M0 ${(index * 80) / 13}h60v${40 / 13}H0z`} />
        ))}
        <path fill="#3C3B6E" d="M0 0h24v21.54H0z" />
        {Array.from({ length: 5 }, (_, row) => Array.from({ length: 6 }, (_, column) => (
          <Star key={`${row}-${column}`} cx={2.2 + column * 3.9} cy={2.4 + row * 4.1} r={1.05} />
        )))}
      </>
    )
  }
}

/**
 * A small, locally drawn flag for each supported holiday country. Drawing the
 * flags here keeps the picker offline and private, and avoids flag emoji,
 * which some desktop systems render as plain country-code letters.
 */
export function CountryFlag({ code, className = '' }: { code: HolidayCountry; className?: string }) {
  const clipId = useId().replace(/:/g, '')
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-country-flag={code}
      viewBox="0 0 60 40"
      preserveAspectRatio="xMidYMid meet"
      className={`h-4 w-6 shrink-0 rounded-[3px] outline outline-1 -outline-offset-1 outline-black/15 dark:outline-white/20 ${className}`}
    >
      <FlagArtwork code={code} clipId={`flag-${clipId}`} />
    </svg>
  )
}
