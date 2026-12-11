// Fake `ctx.dshGo` bridge. Captures contributions and lets tests invoke the
// registered handlers/views exactly like the app would.

export class FakeDshGo {
  constructor() {
    this.handlers = new Map()
    this.strips = new Map()
    this.panels = new Map()
    this.mediaHandlers = new Map()
    this.microHandlers = new Map()
    this.capabilityHandlers = []
  }

  on(id, fn) {
    this.handlers.set(id, fn)
    return () => this.handlers.delete(id)
  }

  strip(id, fn) {
    this.strips.set(id, fn)
    return () => this.strips.delete(id)
  }

  panel(id, spec) {
    this.panels.set(id, spec)
    return () => this.panels.delete(id)
  }

  media(id, fn) {
    this.mediaHandlers.set(id, fn)
    return () => this.mediaHandlers.delete(id)
  }

  micro(id, spec) {
    this.microHandlers.set(id, spec)
    return () => this.microHandlers.delete(id)
  }

  onCapability(fn) {
    this.capabilityHandlers.push(fn)
    return () => {
      const index = this.capabilityHandlers.indexOf(fn)
      if (index !== -1) this.capabilityHandlers.splice(index, 1)
    }
  }

  emitAction(id, scope = {}, event = {}) {
    const handler = this.handlers.get(id)
    if (!handler) throw new Error(`no action handler: ${id}`)
    return handler(scope, { surface: 'composer.actions', id, locale: 'zh', ...event })
  }

  emitStrip(id, scope = {}, caps = { locale: 'zh' }) {
    const starter = this.strips.get(id)
    if (!starter) throw new Error(`no strip: ${id}`)
    const emitted = []
    const cleanup = starter(scope, (value) => emitted.push(value), caps)
    return { emitted, cleanup }
  }

  renderPanel(id, scope = {}, caps = { locale: 'zh', surfaces: ['session.tab'] }) {
    const spec = this.panels.get(id)
    if (!spec?.view) throw new Error(`no panel view: ${id}`)
    return spec.view(scope, caps)
  }

  collectPanelData(id, scope = {}, caps = { locale: 'zh' }) {
    const spec = this.panels.get(id)
    if (!spec?.data) throw new Error(`no panel data: ${id}`)
    const emitted = []
    const cleanup = spec.data(scope, (value) => emitted.push(value), caps)
    return { emitted, cleanup }
  }

  emitPanelAction(id, action, scope = {}, value) {
    const spec = this.panels.get(id)
    const handler = spec?.actions?.[action]
    if (!handler) throw new Error(`no panel action: ${id}/${action}`)
    return handler(scope, { surface: 'panel', id, action, value, locale: 'zh' })
  }
}
