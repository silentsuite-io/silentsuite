// In Playwright, open an empty editable note, click its body, then run
// await page.locator('.cm-cursor-primary').evaluate(checkNoteFocus).
export function checkNoteFocus(cursor) {
  const editor = cursor.closest('.cm-editor')
  const content = editor.querySelector('.cm-content')
  if (document.activeElement !== content) throw new Error('Note body did not take focus')
  for (const element of [content, editor, editor.parentElement]) {
    const style = getComputedStyle(element)
    if (style.outlineStyle !== 'none' || style.boxShadow !== 'none' || parseFloat(style.borderWidth)) {
      throw new Error('Unexpected note body frame')
    }
  }

  // CodeMirror draws a border in a separate layer and hides the native caret.
  const rect = cursor.getBoundingClientRect()
  const viewport = editor.querySelector('.cm-scroller').getBoundingClientRect()
  if (rect.left < viewport.left || rect.right > viewport.right || !rect.width || !rect.height) {
    throw new Error('Clipped or missing caret')
  }
  function luminance(rgb) {
    const [r, g, b] = rgb.match(/[\d.]+/g).map(channel => {
      const c = Number(channel) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const color = getComputedStyle(cursor).borderLeftColor
  let surface = content
  while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement
  const background = getComputedStyle(surface).backgroundColor
  const a = luminance(color), b = luminance(background)
  if (!color.startsWith('rgb(') || (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 3) {
    throw new Error(`Insufficient caret contrast: ${color} on ${background}`)
  }
}
