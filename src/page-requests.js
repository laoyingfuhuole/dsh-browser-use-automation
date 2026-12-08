import { randomBytes } from 'node:crypto'
import { statSync, realpathSync, accessSync, constants, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'

const blockingKinds = new Set(['alert', 'confirm', 'prompt', 'beforeunload'])

export function createPageRequests({ printToPDF, version, interrupt, assertLive, assertOperation, whileLive, directory, remainingDiskBudget, enabled }) {
  const pending = new Map()
  const audit = []
  let capabilities = enabled
  function answer(entry, value) {
    if (!entry.finish) return
    return entry.finish(value)
  }
  function remember(request, outcome) {
    audit.push({ id: request.id, kind: request.kind, outcome })
    if (audit.length > 20) audit.shift()
  }
  function add(kind, detail, finish, sourceFrame) {
    if (!capabilities.requests || (['print', 'upload'].includes(kind) && !capabilities.files)) {
      finish?.({ accepted: false })?.catch?.(() => {})
      const request = { id: randomBytes(16).toString('hex'), kind, ...detail }
      remember(request, 'rejected-component-disabled')
      interrupt('browser request rejected because the required component is disabled; enable it before a new user-requested operation')
      return undefined
    }
    if (pending.size >= 10) {
      finish?.({ accepted: false })?.catch?.(() => {})
      throw new Error('too many pending browser requests; resolve or dismiss existing requests first')
    }
    const request = { id: randomBytes(16).toString('hex'), kind, ...detail }
    pending.set(request.id, { request, version: version(), finish, sourceFrame })
    interrupt(`Browser ${kind} request is pending (${request.id}). Do not retry the page action. Use browser_use_requests to inspect and ask the user in the main conversation.`)
    return request
  }
  function get(id, kind) {
    assertLive()
    const entry = pending.get(id)
    if (!entry || (kind && entry.request.kind !== kind) || entry.version !== version()) {
      throw new Error('stale browser request; inspect current requests before responding')
    }
    return entry
  }
  function resolve(id, accepted, value) {
    const entry = get(id)
    if (typeof accepted !== 'boolean') throw new TypeError('accepted must be boolean')
    if (value !== undefined && (entry.request.kind !== 'prompt' || typeof value !== 'string' || value.length > 10000)) {
      throw new TypeError('value is only valid for a prompt and must be at most 10000 characters')
    }
    if (accepted && !blockingKinds.has(entry.request.kind)) {
      throw new Error('this request requires a dedicated upload or PDF tool, or is unsupported')
    }
    pending.delete(id)
    const result = answer(entry, { accepted, value: value ?? entry.request.defaultValue ?? '' })
    const confirmed = () => {
      remember(entry.request, accepted ? 'accepted' : 'dismissed')
      return { id, accepted }
    }
    return result?.then ? result.then(confirmed) : confirmed()
  }
  async function prepareUpload(id) {
    const entry = get(id, 'upload')
    try {
      await entry.input.check()
    } catch (error) {
      if (pending.get(id) === entry) {
        pending.delete(id)
        remember(entry.request, 'upload-target-invalid')
        await entry.input.dispose()
      }
      throw error
    }
    return get(id, 'upload').request
  }
  function invalidate(predicate = () => true) {
    for (const [id, entry] of pending) {
      if (!predicate(entry)) continue
      try { answer(entry, { accepted: false })?.catch?.(() => {}) } catch (error) {
        console.error(`[dsh-browser-use-automation] could not invalidate browser request ${entry.request.id}: ${error.message}`)
      }
      remember(entry.request, 'invalidated')
      pending.delete(id)
    }
  }
  return {
    setEnabled(value) {
      if (capabilities.requests && !value.requests) invalidate()
      else if (capabilities.files && !value.files) invalidate(entry => ['upload', 'print'].includes(entry.request.kind))
      capabilities = value
    },
    status() { return { requests: [...pending.values()].map(entry => entry.request), audit: [...audit] } },
    assertUnblocked() {
      if ([...pending.values()].some(entry => blockingKinds.has(entry.request.kind))) {
        throw new Error('browser request is pending; use browser_use_requests and respond before another page operation')
      }
    },
    resolve, invalidate,
    add,
    closedDialog(id, accepted) {
      const entry = pending.get(id)
      if (!entry || !['alert', 'confirm', 'prompt', 'beforeunload'].includes(entry.request.kind)) return
      pending.delete(id)
      remember(entry.request, accepted ? 'accepted-in-browser' : 'dismissed-in-browser')
    },
    rejectFileInput(reason) {
      remember({ id: randomBytes(16).toString('hex'), kind: 'upload' }, 'upload-target-invalid')
      interrupt(reason)
    },
    prepareUpload,
    registerFileInput(detail, input, sourceFrame) {
      const request = add('upload', detail, () => input.dispose(), sourceFrame)
      if (request) pending.get(request.id).input = input
    },
    async upload(id, paths, guard) {
      if (!capabilities.files || !capabilities.requests) throw new Error('file or request component disabled')
      guard()
      const entry = get(id, 'upload')
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 32
        || paths.some(path => typeof path !== 'string' || !isAbsolute(path))) {
        throw new TypeError('upload requires 1–32 absolute regular file paths')
      }
      if (!entry.request.multiple && paths.length !== 1) throw new Error('this input accepts only one file')
      const files = paths.map(path => {
        const canonical = realpathSync(path)
        if (!statSync(canonical).isFile()) throw new Error('directory uploads are not supported')
        accessSync(canonical, constants.R_OK)
        return canonical
      })
      await prepareUpload(id)
      guard()
      if (get(id, 'upload') !== entry) throw new Error('upload request changed')
      pending.delete(id)
      // 一次性消耗已审核请求；失败可能已产生页面效果，不把它恢复为可重复上传的授权。
      try {
        await entry.input.select(files)
        remember(entry.request, 'upload-dispatched')
      } catch (error) {
        remember(entry.request, 'upload-dispatch-failed')
        throw error
      } finally { await entry.input.dispose() }
      guard()
      return { id, files: files.length }
    },
    async pdf() {
      if (!capabilities.files) throw new Error('file component disabled')
      assertOperation()
      if ([...pending.values()].some(entry => blockingKinds.has(entry.request.kind))) {
        throw new Error('resolve the pending browser request before PDF export')
      }
      const captured = version()
      const data = await whileLive(() => printToPDF({ printBackground: true }))
      assertOperation()
      if (captured !== version()) throw new Error('page changed during PDF export; inspect before retrying')
      if (!Buffer.isBuffer(data) || data.subarray(0, 5).toString() !== '%PDF-') throw new Error('browser returned invalid PDF data')
      if (data.length > remainingDiskBudget()) throw new Error('download directory budget exhausted; PDF was not saved')
      mkdirSync(directory, { recursive: true })
      const folder = mkdtempSync(join(directory, 'pdf-'))
      const path = join(folder, 'page.pdf')
      writeFileSync(path, data, { flag: 'wx' })
      for (const [id, entry] of pending) if (entry.request.kind === 'print') {
        pending.delete(id)
        remember(entry.request, 'exported-pdf')
      }
      return { path, bytes: data.length, mime: 'application/pdf' }
    },
  }
}
