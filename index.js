import { FreeHandHarness, SHELL } from './src/harness.js'

export const inject = ['systemPrompt']

/**
 * 插件入口：把 FreeHand 工作副本与单 Shell 约束挂载到启用了 `freehand` 预设的 Agent 上。
 */
export function apply(ctx) {
  const harness = new FreeHandHarness(ctx)
  const warn = error => ctx.logger?.warn?.(`freehand harness: ${error instanceof Error ? error.message : String(error)}`)

  // 向 cordis.patch.yml 中的极简提示词模板注入当前会话的 transcript.json 路径与 Shell 名称
  ctx.systemPrompt.variable('freehand_memory', ({ session }) => harness.memoryInstruction(session))
  ctx.systemPrompt.variable('freehand_shell_name', () => SHELL)

  // 监听 Agent 创建、预设切换与销毁，动态挂载/卸载 Harness
  ctx.on('agent/created', ({ agent }) => {
    return harness.attach(agent).catch(warn)
  })
  ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    const agent = harness.agentFor(sessionId)
    if (agent) harness.sync(agent, agentPreset).catch(warn)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    harness.retire(agent)
  })

  // 插件热加载时，补挂接管已经存在的 FreeHand Agent
  for (const agent of ctx.get('agents')?.list?.() ?? []) {
    harness.attach(agent).catch(warn)
  }

  ctx.effect(() => () => harness.dispose())
}
