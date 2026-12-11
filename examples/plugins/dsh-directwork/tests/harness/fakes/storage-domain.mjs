// Fake `ctx.storageDomain` backed by an in-memory snapshot that can be
// dumped and reloaded, so restart-recovery tests are deterministic.

class FakeTable {
  constructor(name, rows, onWrite) {
    this.name = name
    this.rows = rows
    this.onWrite = onWrite
  }

  get size() {
    return this.rows.size
  }

  get(key) {
    return this.rows.get(key)
  }

  keys() {
    return [...this.rows.keys()]
  }

  entries() {
    return [...this.rows.entries()]
  }

  async put(key, value) {
    this.rows.set(key, structuredClone(value))
    this.onWrite()
    return value
  }

  async update(key, fn) {
    if (!this.rows.has(key)) {
      const error = new Error('missing-key')
      error.code = 'missing-key'
      throw error
    }
    const next = await fn(structuredClone(this.rows.get(key)))
    this.rows.set(key, structuredClone(next))
    this.onWrite()
    return next
  }

  async delete(key) {
    const deleted = this.rows.delete(key)
    this.onWrite()
    return deleted
  }

  async deleteMany(keys) {
    let count = 0
    for (const key of keys) if (this.rows.delete(key)) count += 1
    this.onWrite()
    return count
  }

  async refresh() {}
}

class FakeDomain {
  constructor(name, tables, globalValue, onWrite) {
    this.name = name
    this.tables = new Map()
    for (const [table, rows] of Object.entries(tables)) {
      this.tables.set(table, new FakeTable(table, rows, onWrite))
    }
    this.globalValue = globalValue
    this.onWrite = onWrite
    this.closed = false
  }

  table(name) {
    const table = this.tables.get(name)
    if (!table) throw new Error(`unknown table: ${name}`)
    return table
  }

  get global() {
    return {
      get: () => this.globalValue,
      set: async (value) => {
        this.globalValue = structuredClone(value)
        this.onWrite()
        return value
      },
    }
  }

  async close() {
    this.closed = true
  }
}

export class FakeStorageDomain {
  constructor({ seed } = {}) {
    this.domains = new Map()
    this.seed = seed ? structuredClone(seed) : {}
  }

  async open(spec) {
    if (this.domains.has(spec.name)) throw new Error(`already-open: ${spec.name}`)
    const seeded = this.seed[spec.name] ?? {}
    const tables = {}
    for (const table of Object.keys(spec.tables ?? {})) {
      tables[table] = new Map(Object.entries(seeded.tables?.[table] ?? {}))
    }
    const domain = new FakeDomain(
      spec.name,
      tables,
      seeded.global ?? spec.initial ?? null,
      () => this.#snapshotDomain(spec.name, domain),
    )
    this.domains.set(spec.name, domain)
    return domain
  }

  #snapshotDomain(name, domain) {
    const tables = {}
    for (const [table, rows] of domain.tables) tables[table] = Object.fromEntries(rows.entries())
    this.seed[name] = { tables, global: domain.globalValue }
  }

  dump() {
    return structuredClone(this.seed)
  }

  has(name) {
    return this.domains.has(name)
  }
}
