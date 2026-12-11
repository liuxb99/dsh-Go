// Fake `ctx.llm` registry with quota / rate-limit fault injection.
// Model metadata intentionally has no price or "free" flag, matching DSH.

export class FakeLlm {
  constructor() {
    this.providers = new Map()
    this.failures = []
    this.calls = []
  }

  addProvider(provider, models = []) {
    this.providers.set(provider, models.map((model) => (
      typeof model === 'string' ? { id: model, name: model } : { ...model }
    )))
    return this
  }

  failNext(code = 'RATE_LIMIT', { provider = '*', model = '*' } = {}) {
    this.failures.push({ code, provider, model })
    return this
  }

  #maybeFail(operation, provider, model) {
    this.calls.push({ operation, provider, model })
    const index = this.failures.findIndex((failure) => (
      (failure.provider === '*' || failure.provider === provider)
      && (failure.model === '*' || failure.model === model)
    ))
    if (index === -1) return
    const [failure] = this.failures.splice(index, 1)
    const error = new Error(`${failure.code}: injected by FakeLlm`)
    error.code = failure.code
    error.retryable = ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'].includes(failure.code)
    throw error
  }

  listProviders() {
    return [...this.providers.keys()]
  }

  async listModels(provider) {
    this.#maybeFail('listModels', provider, '*')
    if (!this.providers.has(provider)) throw new Error(`unknown provider: ${provider}`)
    return this.providers.get(provider).map((model) => ({ ...model }))
  }

  async resolveModelInfo(provider, model, _signal) {
    this.#maybeFail('resolveModelInfo', provider, model)
    const found = (this.providers.get(provider) ?? []).find((entry) => entry.id === model)
    if (!found) throw new Error(`unknown model: ${provider}/${model}`)
    return {
      provider,
      id: found.id,
      name: found.name ?? found.id,
      contextWindow: found.contextWindow ?? 128000,
      reasoningEfforts: found.reasoningEfforts ?? [],
    }
  }
}
