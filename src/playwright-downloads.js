// Chromium reports byte counts before Playwright exposes a finished Download stream.
// Stage by browser-generated GUID, then publish only a verified, within-budget file.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { downloadFilename, downloadLimits, remainingDiskBudget } from './download-quota.js'

export class DownloadStore {
  constructor(root, env) {
    this.root = root
    this.limits = downloadLimits(env)
    this.active = new Map()
    this.history = new Map()
    this.staging = new Set()
  }

  outputDirectory() {
    if (!isAbsolute(this.root)) throw new Error('BROWSER_USE_DOWNLOAD_DIR must be an absolute directory path')
    return this.root
  }

  available() {
    return remainingDiskBudget(this.outputDirectory(), this.limits.directoryBytes, [
      ...this.active.values(), ...[...this.staging].map(directory => ({ directory, budget: 0 })),
    ])
  }

  list(id) {
    return (this.history.get(id) || []).map(entry => ({ ...entry }))
  }

  async attach(session, ownerOfFrame, enabled) {
    // Chromium accepts the destination before it exists. Touch disk only when a
    // download starts, so browsing works even if this volume is unavailable.
    const staging = isAbsolute(this.root) ? join(this.root, '.incoming-' + randomUUID()) : undefined
    const jobs = new Map()
    const cancel = guid => session.send('Browser.cancelDownload', { guid }).catch(() => {})
    const trim = id => {
      const history = this.history.get(id)
      while (history?.length > 50) {
        const index = history.findIndex(item => item.state !== 'progressing')
        if (index < 0) break
        history.splice(index, 1)
      }
    }
    const finish = (guid, error) => {
      const job = jobs.get(guid)
      if (!job) return
      jobs.delete(guid)
      this.active.delete(guid)
      const source = staging && join(staging, guid)
      try {
        if (error || job.entry.error) throw new Error(job.entry.error || error)
        const size = statSync(source).size
        if (size > job.budget) throw new Error('download exceeded its byte budget')
        const path = join(job.directory, job.entry.filename)
        renameSync(source, path)
        Object.assign(job.entry, { path, receivedBytes: size, state: 'completed' })
      } catch (failure) {
        Object.assign(job.entry, { state: 'failed', error: failure.message })
        try {
          if (job.directory) rmSync(job.directory, { recursive: true, force: true })
          if (source && existsSync(source)) rmSync(source, { force: true })
        } catch (error) { job.entry.error += ': ' + error.message }
      }
      trim(job.id)
    }
    session.on('Browser.downloadWillBegin', ({ guid, frameId, suggestedFilename }) => {
      if (!/^[a-f\d-]{36}$/i.test(guid)) { void cancel(guid); return }
      const id = ownerOfFrame(frameId)
      const entry = { id: guid, filename: downloadFilename(suggestedFilename), state: 'progressing', receivedBytes: 0, totalBytes: 0 }
      const job = { id, entry, budget: 0 }
      jobs.set(guid, job)
      try {
        if (!id) throw new Error('unknown download source')
        const history = this.history.get(id) ?? []
        this.history.set(id, history)
        history.push(entry)
        trim(id)
        if (!enabled()) throw new Error('file component disabled')
        if (this.active.size >= this.limits.concurrent) throw new Error('concurrent download limit reached')
        const root = this.outputDirectory()
        mkdirSync(staging, { recursive: true, mode: 0o700 })
        job.directory = mkdtempSync(join(root, 'download-'))
        this.active.set(guid, job)
      } catch (failure) {
        entry.error = failure.message
        void cancel(guid)
      }
    })
    session.on('Browser.downloadProgress', ({ guid, receivedBytes, totalBytes, state }) => {
      const job = jobs.get(guid)
      if (!job) return
      Object.assign(job.entry, { receivedBytes, totalBytes })
      // downloadWillBegin has no content length. Reserve a concurrency slot there
      // and charge bytes on the first informative progress event. Unknown-length
      // streams retain a conservative reservation until Chromium supplies a total.
      if (!job.entry.error && (receivedBytes > 0 || totalBytes > 0 || state === 'completed')) {
        try {
          if (!job.budget) {
            const available = this.available()
            if (!available || totalBytes > available) throw new Error('download directory budget exhausted')
            job.budget = Math.min(available, this.limits.fileBytes)
          }
          if (Math.max(receivedBytes, totalBytes) > job.budget) throw new Error('download exceeded its byte budget')
          if (totalBytes > 0) job.budget = Math.max(receivedBytes, totalBytes)
        } catch (error) {
          job.entry.error = error.message
          void cancel(guid)
        }
      }
      if (state !== 'inProgress') finish(guid, state === 'completed' ? undefined : state)
    })
    await session.send('Browser.setDownloadBehavior', {
      ...(staging ? { behavior: 'allowAndName', downloadPath: staging } : { behavior: 'deny' }),
      eventsEnabled: true,
    })
    if (staging) this.staging.add(staging)
    const stagingDirs = this.staging
    return {
      cancel(id, reason = 'file component disabled') {
        for (const [guid, job] of jobs) {
          if (id !== undefined && job.id !== id) continue
          job.entry.error = reason
          void cancel(guid)
        }
      },
      dispose() {
        for (const guid of jobs.keys()) finish(guid, 'browser closed')
        stagingDirs.delete(staging)
        try {
          if (staging && existsSync(staging)) rmSync(staging, { recursive: true, force: true })
        } catch (error) {
          console.error('Could not clean up browser download staging directory:', error.message)
        }
      },
    }
  }
}
