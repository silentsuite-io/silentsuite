import { ACCENT_STORAGE_KEY, APPEARANCE_INIT_SCRIPT } from './appearance'

// Self-contained: the same function runs in the static page before paint and on a
// foreground presentation read. Only the choice is stored, never the wallpaper palette.
export function applyPhonePalette(hex: string) {
  if (typeof hex !== 'string' || hex.length !== 66 || !/^[0-9a-f]+$/.test(hex)) return
  const root = document.documentElement
  // Match the luminance of the tested emerald scale in linear RGB. Move each
  // system tone towards black or white, including on monochrome and pale themes.
  const targets = [0.9468, 0.8758, 0.7687, 0.6389, 0.4962, 0.3639, 0.2286, 0.1415, 0.0867, 0.058, 0.0193]
  const shades = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]
  targets.forEach((target, i) => {
    const linear = (offset: number) => {
      const start = i * 6 + offset
      const x = parseInt(hex.slice(start, start + 2), 16) / 255
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    }
    const r = linear(0), g = linear(2), b = linear(4)
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const channel = (value: number) => {
      const x = luminance > target ? value * target / luminance
        : value + (1 - value) * (target - luminance) / (1 - luminance)
      return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055))
    }
    root.style.setProperty('--phone-accent-' + shades[i], [r, g, b].map(channel).join(' '))
  })
}

// Android prepends a comment to the local document. Keep phone values out of the
// inline script itself so every device uses the same content security policy hash.
export const ANDROID_APPEARANCE_INIT_SCRIPT = APPEARANCE_INIT_SCRIPT + `;
(function(){
  var prefix='android-accent:';
  var marker=Array.from(document.childNodes).find(function(n){return n.nodeType===8 && n.data.startsWith(prefix)});
  if(!marker)return;
  (${applyPhonePalette.toString()})(marker.data.slice(prefix.length));
  var root=document.documentElement;
  try {
    if(root.style.getPropertyValue('--phone-accent-600') && localStorage.getItem(${JSON.stringify(ACCENT_STORAGE_KEY)})==='phone')
      root.setAttribute('data-accent','phone');
  }catch(e){}
})()`
