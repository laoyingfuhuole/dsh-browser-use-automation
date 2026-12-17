// Run from the isolated consumer directory so the plugin and DSH share the same SDK.
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import * as core from 'dsh-browser-use-automation'

const ctx = new Context()
const agent = { id: 'browser-compat' }
const scoped = typeof Tools.prototype.setRoot === 'function'
const expected = { activeTabId: '', tabs: [] }
const signal = AbortSignal.timeout(5000)

async function guidance() {
  const prompt = await ctx.systemPrompt.assemble({ scope: agent })
  return prompt.sections.filter(section => section.name.includes('browser-use'))
    .map(section => section.text).join('')
}

try {
  if (scoped) {
    // Register the state service for prompt assembly without opening a session.
    const { SessionDataService } = await import('@deepseek-ai/dsh-session-data')
    const { default: Projections } = await import('@deepseek-ai/dsh-session-projection')
    await ctx.plugin(SessionDataService)
    await ctx.plugin(Projections)
  }
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  if (scoped) await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native'))
  await ctx.plugin(core)
  for (const group of ['basic', 'read', 'files', 'requests']) {
    await ctx.plugin(await import('dsh-browser-use-automation/' + group))
  }
  const advanced = ctx.plugin(await import('dsh-browser-use-automation/eval'))
  await advanced

  const name = 'browser_use_tabs'
  const args = { action: 'list' }
  if (!scoped) {
    assert.equal(ctx.tools.schemas().length, 25)
    assert.deepEqual(await ctx.tools.get(name).execute(args, { agent, signal }), expected)
    console.log('PASS: legacy DSH registration and cold tab query')
  } else {
    const scope = createScope(ctx, agent)
    const tools = scope.ctx.get('tools')
    assert.equal(ctx.tools.getAll(agent).length, 25)
    const batch = await ctx.tools.execute({
      agent, signal, calls: [{ id: 'tabs', type: 'tool-call', name, arguments: JSON.stringify(args) }],
    })
    assert.deepEqual(batch.results[0].result.value, expected)
    assert.match(await guidance(), /browser_use_eval/)
    assert.match(await guidance(), /browser_use_review/)
    const hideReview = tools.restrict({ allow: ctx.tools.getAll(agent).map(t => t.name).filter(name => name !== 'browser_use_review') })
    assert.doesNotMatch(await guidance(), /browser_use_review/)
    assert.match(await guidance(), /browser_use_tabs/)
    hideReview()
    const restore = tools.restrict({ allow: [] })
    assert.equal(ctx.tools.getAll(agent).length, 0)
    assert.equal(await guidance(), '')
    restore()
    const readOnly = tools.restrict({ allow: ['browser_use_read'] })
    const readPrompt = await guidance()
    assert.match(readPrompt, /browser_use_read/)
    assert.doesNotMatch(readPrompt, /browser_use_tabs|browser_use_eval|browser_use_upload/)
    readOnly()

    const { PtcToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-ptc')
    // Only binding visibility and schema projection need testing here.
    const ptc = new PtcToolRegistry(ctx, {
      name: 'run_code', runtime: { language: 'typescript', programFormat: 'function-body' },
    })
    tools.setRoot(ptc)
    assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name), ['run_code'])
    assert.equal(ptc.bindings(agent).length, 25)
    assert.match(await guidance(), /browser_use_eval/)
    await advanced.dispose()
    assert.equal(ptc.bindings(agent).length, 24)
    assert.doesNotMatch(await guidance(), /browser_use_eval/)
    assert.match(await guidance(), /browser_use_read/)
    await scope.dispose()
    console.log('PASS: DSH Native dispatch, scoped guidance, PTC bindings and component disposal')
  }
} finally {
  await ctx.fiber.dispose()
}
