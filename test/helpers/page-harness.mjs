import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { createPage } from '../../src/playwright-page.js'

// A minimal DOM executes the actual snapshot/target scripts; this is not a layout engine.
function createDOM() {
  class HTMLElement {
    getClientRects() { return [{}] }
    closest() { return null }
    matches(selector) { return selector === ':disabled' && this.disabled === true }
  }
  const document = { title: 'Fixture', readyState: 'complete', activeElement: null }
  const location = { href: 'https://example.test/' }
  const element = Object.assign(new HTMLElement(), {
    tagName: 'INPUT', type: 'text', id: 'field', value: '', isConnected: true,
    ownerDocument: document, style: {},
    getAttribute(name) { return name === 'name' ? 'field' : null },
    matches(selector) { return selector === ':disabled' ? this.disabled === true : true },
    getBoundingClientRect() { return { left: 10, top: 20, width: 100, height: 30 } },
    scrollIntoView() {}, contains(node) { return node === this }, closest() { return null },
    focus() { document.activeElement = this },
  })
  document.body = Object.assign(new HTMLElement(), { innerText: 'Fixture page', appendChild() {} })
  document.documentElement = document.body
  document.querySelectorAll = () => [element]
  document.querySelector = () => element
  document.elementFromPoint = () => element
  document.getElementById = () => null
  document.createElement = () => { throw new Error('Decorative cursor DOM intentionally not modeled') }
  const context = vm.createContext({
    document, location, HTMLElement, CSS: { escape: text => text },
    getComputedStyle: node => ({ display: 'block', visibility: 'visible', opacity: '1', ...node.style }),
  })
  return { context, document, location, element }
}

// Run the plugin's page operations against a small DOM, recording the CDP input events.
export function pageHarness() {
  const dom = createDOM()
  const commands = []
  const evaluate = expression => vm.runInContext(expression, dom.context, { timeout: 1000 })
  const frame = { childFrames: () => [], evaluate }
  const session = Object.assign(new EventEmitter(), { async send(method, params) {
    commands.push({ method, params })
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'fixture' } }
    if (method === 'Runtime.evaluate') {
      try { return { result: { value: await evaluate(params.expression) } } }
      catch (error) { return { exceptionDetails: { text: error.message } } }
    }
    if (method === 'Input.insertText') dom.element.value += params.text
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1300, clientHeight: 800 } }
    return {}
  } })
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ newCDPSession: async () => session }), mainFrame: () => frame, url: () => dom.location.href,
  })
  const conversation = { tabs: new Map(), host: { trackFrames() {} } }
  const client = { downloads: {}, capabilities: () => ({}), settings: { options: { headless: true } } }
  const tab = createPage(page, conversation, client)
  return { ...dom, page, frame, commands, conversation, tab, run: (op, args = {}) => tab.run(op, args, new AbortController().signal) }
}
