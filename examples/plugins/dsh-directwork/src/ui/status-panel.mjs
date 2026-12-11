// Declarative status panel for the dsh-go bridge.
// v1 components only; no secrets, no unbounded user text.

const zhLocale = (locale) => !String(locale ?? 'zh').startsWith('en')

function clampText(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

export function panelView(status = {}, caps = {}) {
  const zh = zhLocale(caps?.locale)
  const active = Number.isFinite(status.activeTasks) ? status.activeTasks : 0
  const capacity = Number.isFinite(status.capacity) ? status.capacity : 0
  const adapters = Array.isArray(status.adapters) ? status.adapters : []

  return {
    v: 1,
    type: 'stack',
    title: zh ? '远程派工' : 'Remote dispatch',
    children: [
      {
        type: 'metric',
        label: zh ? '在线' : 'Online',
        value: status.online ? (zh ? '是' : 'yes') : (zh ? '否' : 'no'),
        tone: status.online ? 'good' : 'bad',
      },
      {
        type: 'metric',
        label: zh ? '执行中' : 'Active',
        value: `${active}/${capacity}`,
      },
      {
        type: 'keyValue',
        items: [
          [zh ? '阶段' : 'Phase', clampText(status.phase ?? 'idle', 24)],
          [zh ? '最近回报' : 'Last report', clampText(status.lastReport || (zh ? '无' : 'none'), 60)],
        ],
      },
      {
        type: 'text',
        text: adapters.length
          ? (zh ? `已接入：${adapters.join('、')}` : `Attached: ${adapters.join(', ')}`)
          : (zh ? '扩展点尚未接入' : 'Extension points not wired yet'),
        tone: 'muted',
      },
      {
        type: 'actions',
        items: [{ label: zh ? '刷新' : 'Refresh', action: 'refresh' }],
      },
    ],
  }
}
