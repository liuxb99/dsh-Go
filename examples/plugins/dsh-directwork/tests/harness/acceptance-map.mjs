// The user's ten required Android acceptance scenarios, mapped to test tags.
//
// `testTag` matches the `[Sxx]` prefix in a test name. `layer` is the layer of
// the mapped evidence (unit/integration), never the acceptance layer: every
// scenario still requires a real Android device for PASS.
// `deviceGap` is the exact missing device-only condition. A scenario with a
// passing test but a non-null deviceGap can only be PARTIAL, and a scenario
// with no test is NOT_TESTED - a unit test never marks a device scenario PASS.

export const SCENARIOS = [
  {
    id: 'S01',
    title: '前台接单并执行',
    titleEn: 'Foreground dispatch',
    testTag: 'S01',
    layer: 'integration',
    deviceGap: '需要真机 Android 前台 + 真实 DirectWork 队列与 DSH Go 引擎；现有测试只验证插件接线与 dshGo 表面注册。',
  },
  {
    id: 'S02',
    title: '后台执行',
    titleEn: 'Background execution',
    testTag: null,
    layer: 'device',
    deviceGap: '需要在真机上退到后台（Doze/后台限制）仍能执行；没有第二个设备，也没有 adb 可脚本化前后台切换。',
  },
  {
    id: 'S03',
    title: '锁屏执行',
    titleEn: 'Lock screen',
    testTag: null,
    layer: 'device',
    deviceGap: '需要在真机锁屏状态下验证；本机无 adb，无法脚本化锁屏/唤醒。',
  },
  {
    id: 'S04',
    title: '多对话并发',
    titleEn: 'Multiple conversations',
    testTag: 'S04',
    layer: 'integration',
    deviceGap: '需要真机同时开多个对话并发执行；现有测试只验证 fake agents 的并发会话模型。',
  },
  {
    id: 'S05',
    title: '网络断开/恢复',
    titleEn: 'Network loss and recovery',
    testTag: 'S05',
    layer: 'integration',
    deviceGap: '需要真机断网/恢复（飞行模式、Wi-Fi→移动数据）；现有测试只验证 fake DirectWork 的故障注入。',
  },
  {
    id: 'S06',
    title: 'DSH Go 重启恢复',
    titleEn: 'DSH Go restart recovery',
    testTag: 'S06',
    layer: 'integration',
    deviceGap: '需要真机杀掉/重启 DSH Go 后恢复未完成任务；现有测试只验证 storageDomain 快照重载。',
  },
  {
    id: 'S07',
    title: '模型配额耗尽',
    titleEn: 'Model quota exhausted',
    testTag: 'S07',
    layer: 'unit',
    deviceGap: '需要真实模型配额耗尽（429/quota）与免费模型切换；现有测试只验证 fake llm 的错误路径。',
  },
  {
    id: 'S08',
    title: '远程项目自动建对话',
    titleEn: 'Remote project auto-conversation',
    testTag: 'S08',
    layer: 'integration',
    deviceGap: '需要真实项目目录 + 真实 DSH 会话自动创建；现有测试只验证 harness 记录了 cwd/preset。',
  },
  {
    id: 'S09',
    title: 'GitHub 提交与回报',
    titleEn: 'GitHub commit and report',
    testTag: null,
    layer: 'device',
    deviceGap: '需要真实 GitHub 远端推送与 DirectWork 回报；本机没有配置远端凭据，不能伪造。',
  },
  {
    id: 'S10',
    title: 'DirectWork 全链路端到端',
    titleEn: 'Full DirectWork end-to-end',
    testTag: null,
    layer: 'device',
    deviceGap: '需要真实 DirectWork 生产队列 + 真机 DSH Go 端到端；没有生产凭据与设备。',
  },
]
