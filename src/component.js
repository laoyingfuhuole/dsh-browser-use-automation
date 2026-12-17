import { registerTools } from './tools.js'
import { componentPrompts, corePrompt, reviewPrompt } from './prompts.js'
import groups from './components.json' with { type: 'json' }

// All registrations share one section. DSH supplies the allowed binding names
// even when the PTC registry only exposes run_code as a top-level tool.
const browserGuidance = {
  section: 'tool:dsh-browser-use-automation',
  order: 'TOOL_WEB_FETCH',
  text(available) {
    const names = new Set(available)
    const sections = [corePrompt]
    for (const [group, definition] of Object.entries(groups)) {
      if (definition.tools.every(name => name === 'browser_use_review' || names.has(name))) sections.push(componentPrompts[group])
    }
    if (names.has('browser_use_review')) sections.push(reviewPrompt)
    return sections.join('\n')
  },
}

export function mountComponent(ctx, group) {
  const core = ctx.get('browserUse')
  if (!core) throw new Error('browser core service is unavailable')
  const lease = core.mount(group)
  let unregister
  let removePrompt
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try { unregister?.() } finally {
      try { removePrompt?.() } finally { lease.dispose() }
    }
  }
  try {
    // 工具与提示都属于组件自己的 fiber；关闭组件不卸载共享浏览器或其他组件。
    ctx.effect(() => cleanup)
    const scoped = typeof ctx.tools.setRoot === 'function'
    unregister = registerTools(ctx, lease, core.config, {
      names: groups[group].tools, signal: lease.signal,
      guidance: scoped ? browserGuidance : undefined,
      approvalSignal: () => core.leases.get('requests')?.signal,
    })
    if (!scoped) {
      const text = group === 'basic' ? componentPrompts.basic + ' ' + reviewPrompt : componentPrompts[group]
      removePrompt = ctx.systemPrompt.section({ name: `tool:browser-use-${group}`, order: 151, text })
    }
  } catch (error) {
    cleanup()
    throw error
  }
}
