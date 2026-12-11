// Report policy for dsh-directwork: what may ever be written back to
// DirectWork/Supabase. The rule is deliberately strict: progress and results
// are bounded summaries plus evidence pointers, never full conversation logs
// and never credentials.

export class ReportPolicyError extends Error {
  constructor(code, path, message) {
    super(message)
    this.name = 'ReportPolicyError'
    this.code = code
    this.path = path
  }
}

// Keys that would carry model context or a chat transcript.
const FORBIDDEN_KEY = /(transcript|conversation|chat[_-]?history|messages?|prompt|completion|tool[_-]?calls?|reasoning|thinking)/i

const SECRET_PATTERNS = [
  /\bsbp_[A-Za-z0-9_-]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._-]{10,}/gi,
]

export function redactSecrets(text) {
  let out = String(text)
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]')
  return out
}

// Walks a report payload and rejects anything that looks like a conversation
// log, an unbounded blob, or a deeply nested structure.
export function assertNoConversationLogs(value, options = {}) {
  const { maxTextLength = 2000, maxLines = 40, maxDepth = 6, path = '$' } = options
  const visit = (node, currentPath, depth) => {
    if (depth > maxDepth) throw new ReportPolicyError('too_deep', currentPath, 'report payload is nested too deeply')
    if (node === null || node === undefined) return
    if (typeof node === 'string') {
      if (node.length > maxTextLength) throw new ReportPolicyError('text_too_long', currentPath, `text exceeds ${maxTextLength} characters`)
      if (node.split('\n').length > maxLines) throw new ReportPolicyError('too_many_lines', currentPath, `text exceeds ${maxLines} lines`)
      return
    }
    if (typeof node === 'number' || typeof node === 'boolean') return
    if (Array.isArray(node)) {
      if (node.length > 100) throw new ReportPolicyError('array_too_long', currentPath, 'array exceeds 100 items')
      node.forEach((item, index) => visit(item, `${currentPath}[${index}]`, depth + 1))
      return
    }
    if (typeof node === 'object') {
      for (const [key, item] of Object.entries(node)) {
        const childPath = `${currentPath}.${key}`
        if (FORBIDDEN_KEY.test(key)) throw new ReportPolicyError('forbidden_field', childPath, `field ${key} is not allowed in a DirectWork report`)
        visit(item, childPath, depth + 1)
      }
      return
    }
    throw new ReportPolicyError('unsupported_type', currentPath, `unsupported type ${typeof node}`)
  }
  visit(value, path, 0)
  return value
}

// The only report builder the adapter uses. Whitelisted fields, bounded text,
// secrets redacted.
export function buildWorkReport({ round, state, summary, evidence = [], metrics = {} }) {
  if (typeof round !== 'string' || round.trim() === '') throw new ReportPolicyError('round_required', '$.round', 'round is required')
  if (typeof state !== 'string' || state.trim() === '') throw new ReportPolicyError('state_required', '$.state', 'state is required')
  const report = {
    round,
    state,
    summary: redactSecrets(String(summary ?? '')).slice(0, 500),
    evidence: evidence.slice(0, 10).map((item) => redactSecrets(String(item)).slice(0, 200)),
    metrics: Object.fromEntries(
      Object.entries(metrics)
        .filter(([, value]) => ['number', 'boolean'].includes(typeof value))
        .slice(0, 20),
    ),
  }
  return assertNoConversationLogs(report)
}
