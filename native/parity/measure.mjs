/** Runs in the page: where each visible element with text, a control, an icon or a surface is, and its style. */
export function measure() {
  const px = number => Math.round(number * 100) / 100
  const clear = color => color === 'rgba(0, 0, 0, 0)' || color === 'transparent'
  const found = new Map()
  const elements = []
  for (const element of document.body.querySelectorAll('*')) {
    if (element.parentElement?.closest('svg') || ['SCRIPT', 'STYLE', 'OPTION'].includes(element.tagName)) continue
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    const box = element.getBoundingClientRect()
    // Texts for screen readers only are one pixel large.
    if (box.width < 2 && box.height < 2) continue
    if (box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth || box.top >= innerHeight) continue
    const css = getComputedStyle(element)
    const tag = element.tagName.toLowerCase()
    const text = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
      .map(node => node.data).join(' ').replace(/\s+/g, ' ').trim()
    const sides = ['Top', 'Right', 'Bottom', 'Left']
    const hasBorder = sides.some(side => parseFloat(css[`border${side}Width`]) > 0 && !clear(css[`border${side}Color`]))
    const hasSurface = !clear(css.backgroundColor) || css.backgroundImage !== 'none' || css.boxShadow !== 'none'
    const isControl = ['button', 'input', 'select', 'textarea', 'a', 'img', 'canvas', 'svg'].includes(tag) || element.role
    if (!text && !hasBorder && !hasSurface && !isControl) continue
    const each = name => {
      const values = sides.map(side => css[name(side)])
      return values.every(value => value === values[0]) ? values[0] : values.join(' | ')
    }
    const style = {
      // The build names its own copy of Inter interLatin and interLatinExt.
      font: css.fontFamily.split(',')[0].replaceAll('"', '').replace(/^interLatin\w*/, 'Inter'), size: css.fontSize, weight: css.fontWeight,
      lineHeight: css.lineHeight, letterSpacing: css.letterSpacing, color: css.color, background: css.backgroundColor,
      padding: each(side => `padding${side}`),
      border: each(side => `border${side}Width`) === '0px' ? 'none'
        : `${each(side => `border${side}Width`)} ${each(side => `border${side}Style`)} ${each(side => `border${side}Color`)}`,
      radius: css.borderRadius,
    }
    if (css.backgroundImage !== 'none') style.image = css.backgroundImage.slice(0, 300)
    if (css.boxShadow !== 'none') style.shadow = css.boxShadow
    if (css.outlineStyle !== 'none') style.outline = `${css.outlineWidth} ${css.outlineStyle} ${css.outlineColor}`
    if (css.opacity !== '1') style.opacity = css.opacity
    if (css.textTransform !== 'none') style.transform = css.textTransform
    if (css.textDecorationLine !== 'none') style.decoration = css.textDecorationLine
    if (css.textAlign !== 'start') style.align = css.textAlign
    let parent = element.parentElement
    while (parent && !found.has(parent)) parent = parent.parentElement
    const entry = { tag, box: [px(box.x), px(box.y), px(box.width), px(box.height)] }
    if (parent) entry.in = found.get(parent)
    if (element.role) entry.role = element.role
    if (element.ariaLabel) entry.name = element.ariaLabel.slice(0, 120)
    if (text) entry.text = text.slice(0, 120)
    if (['input', 'textarea', 'select'].includes(tag)) entry.value = String(element.value).slice(0, 120)
    if (element.placeholder) entry.placeholder = element.placeholder
    if (tag === 'svg') entry.icon = /\blucide-([\w-]+)/.exec(element.getAttribute('class') ?? '')?.[1] ?? 'other'
    if (element.disabled) entry.disabled = true
    if (element === document.activeElement) entry.focused = true
    entry.style = style
    found.set(element, elements.length)
    elements.push(entry)
  }
  return elements
}
