// Natural-language tasks used by the E2E harness. They look like real
// dispatches from DirectWork (Chinese and English) but stay tiny on purpose:
// the harness checks the loop, not model quality.

export const TASKS = Object.freeze([
  {
    id: 'e2e-1',
    dispatchId: 'dispatch-e2e-1',
    projectId: 'dsh-directwork',
    prompt: '跑一次單元測試，回報通過與失敗的數量。',
  },
  {
    id: 'e2e-2',
    dispatchId: 'dispatch-e2e-2',
    projectId: 'dsh-directwork',
    prompt: 'Fix the failing manifest test and report the changed file.',
  },
  {
    id: 'e2e-3',
    dispatchId: 'dispatch-e2e-3',
    projectId: 'dsh-directwork',
    prompt: '整理這一輪的驗收結果，列出 PASS 與 NOT_TESTED 的項目。',
  },
])
