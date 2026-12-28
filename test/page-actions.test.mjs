import test from 'node:test'
import assert from 'node:assert/strict'
import { pageHarness } from './helpers/page-harness.mjs'

test('read cursors preserve Unicode boundaries, require progress and stay bound to the original tab and content', async () => {
  const a = pageHarness()
  const b = pageHarness()
  a.element.innerText = b.element.innerText = 'A😀B'
  const first = await a.run('read', { selector: '#field', maxChars: 1 })
  assert.equal(first.text, 'A')
  const cursor = first.nextCursor
  await assert.rejects(a.run('read', { cursor, maxChars: 1 }), /increase maxChars/)
  assert.equal((await a.run('read', { cursor, maxChars: 2 })).text, '😀')
  await assert.rejects(b.run('read', { cursor }), /wrong window|invalid cursor/)
  await assert.rejects(a.run('read', { cursor, selector: 'main' }), /stale read cursor/)
  a.element.innerText = 'C😀D'
  await assert.rejects(a.run('read', { cursor }), /page content changed/)
  a.page.emit('framenavigated', a.frame)
  await assert.rejects(a.run('read', { cursor }), /stale read cursor/)
})

test('snapshot refs stay usable after reading but expire after refresh, navigation or DOM replacement', async () => {
  const a = pageHarness()
  const snapshot = () => a.run('snapshot')
  const [{ ref }] = (await snapshot()).elements
  await a.run('read')
  assert.equal((await a.run('hover', { ref })).dispatched, true)
  const [fresh] = (await snapshot()).elements
  await assert.rejects(a.run('hover', { ref }), /stale/)
  a.element.isConnected = false
  await assert.rejects(a.run('hover', { ref: fresh.ref }), /removed/)
  a.page.emit('framenavigated', a.frame)
  await assert.rejects(a.run('hover', { ref: fresh.ref }), /stale/)
})

test('target resolution overrides CSS smooth scrolling before testing the hit point', async () => {
  const page = pageHarness()
  const [{ ref }] = (await page.run('snapshot')).elements
  let inView = false
  page.element.scrollIntoView = options => { inView = options.behavior === 'instant' }
  page.document.elementFromPoint = () => inView ? page.element : null
  assert.equal((await page.run('hover', { ref })).dispatched, true)
  page.document.elementFromPoint = () => page.document.body
  await assert.rejects(page.run('click', { ref }), /covered/)
  assert.equal(page.commands.some(event => event.params?.type === 'mousePressed'), false)
})

test('Space and Enter dispatch default text while modifier shortcuts and key releases omit it', async () => {
  for (const [key, text] of [['Space', ' '], ['Enter', '\r'], ['Shift+Enter', '\r'], ['Mod+Space', undefined]]) {
    const page = pageHarness()
    await page.run('key', { key })
    const events = page.commands.filter(event => event.method === 'Input.dispatchKeyEvent').map(event => event.params)
    assert.equal(events.find(event => event.type === 'keyDown' && ['Enter', 'Space'].includes(event.code)).text, text)
    assert.ok(events.filter(event => event.type === 'keyUp').every(event => !Object.hasOwn(event, 'text')))
  }
})

test('fast typing splits by code point and never sends input to a covered field', async () => {
  const a = pageHarness()
  const [{ ref }] = (await a.run('snapshot')).elements
  const text = '😀'.repeat(600)
  assert.equal((await a.run('type', { ref, text, mode: 'fast' })).typed, 600)
  assert.equal(a.element.value, text)
  assert.deepEqual(a.commands.filter(c => c.method === 'Input.insertText').map(c => [...c.params.text].length), [256, 256, 88])
  a.document.elementFromPoint = () => a.document.body
  await assert.rejects(a.run('type', { ref, text: 'wrong', mode: 'fast' }), /covered/)
  assert.equal(a.element.value, text)
})

test('direct page calls enforce the same open, scroll and wait conditions as registered tools', async () => {
  const page = pageHarness()
  await page.tab.ready
  const count = page.commands.length
  await assert.rejects(page.run('navigate', { url: 'file:///tmp/test' }), /unsupported URL protocol/)
  await assert.rejects(page.run('scroll', { deltaY: 0 }), /cannot both be zero/)
  for (const key of ['url', 'text', 'selector']) {
    await assert.rejects(page.run('wait', { [key]: '  ' }), new RegExp('wait ' + key + ' must be'))
  }
  assert.equal(page.commands.length, count)
  assert.equal((await page.run('wait')).ready, true)
  page.document.body.innerText = 'a test b'
  assert.equal((await page.run('wait', { text: ' test ', selector: 'body', url: 'https://example.' })).ready, true)
  const miss = await page.run('wait', { text: '  test ', timeoutMs: 250 })
  assert.equal(miss.ready, false)
})

test('scroll rejects out-of-viewport points and eval truncation preserves the last complete code point', async () => {
  const a = pageHarness()
  assert.deepEqual(await a.run('scroll', { deltaX: 10, deltaY: 0 }), { dispatched: true, x: 650, y: 400, deltaX: 10, deltaY: 0 })
  await assert.rejects(a.run('scroll', { y: 801 }), /scroll/)
  const result = await a.run('eval', { expression: '"x".repeat(999999) + "😀"' })
  assert.equal(result.truncated, true)
  assert.equal(result.value.length, 999999)
})
