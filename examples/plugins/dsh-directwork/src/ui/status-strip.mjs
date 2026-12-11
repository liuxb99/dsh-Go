// Declarative status strip for the dsh-go composer.
// The app caps strip text at 24 characters; counts are always short.

export const STRIP_MAX_CHARS = 24

const zhLocale = (locale) => !String(locale ?? 'zh').startsWith('en')

function clampText(text, max = STRIP_MAX_CHARS) {
  const chars = Array.from(String(text))
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

export function stripText(status = {}, locale = 'zh') {
  const zh = zhLocale(locale)
  const active = Number.isFinite(status.activeTasks) ? status.activeTasks : 0
  const capacity = Number.isFinite(status.capacity) ? status.capacity : 0
  if (!status.online) return clampText(zh ? '远程派工：离线' : 'Dispatch: offline')
  return clampText(zh ? `派工：${active}/${capacity} 执行中` : `Dispatch: ${active}/${capacity} active`)
}

export function stripView(status = {}, locale = 'zh') {
  return {
    text: clampText(stripText(status, locale)),
    icon: 'team',
    tone: status.online ? 'info' : 'warn',
  }
}
