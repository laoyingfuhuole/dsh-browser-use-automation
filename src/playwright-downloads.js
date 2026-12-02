// Chromium reports byte counts before Playwright exposes a finished Download stream.
// Stage by browser-generated GUID, then publish only a verified, within-budget file.
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import quota from '../host/download-quota.cjs'

export class DownloadStore {
  constructor(root, env) {
    this.root = root
    this.limits = quota.downloadLimits(env)
    this.active = new Map()
    this.history = new Map()
    this.staging = new Set()
  }

  available() {
    return quota.remainingDiskBudget(this.root, this.limits.directoryBytes, [
      ...this.active.values(), ...[...this.staging].map(directory => ({ directory, budget: 0 })),
    ])
  }

  list(id) {
    return (this.history.get(id) || []).map(entry => ({ ...entry }))
  }

  async attach(session, id, enabled) {
    mkdirSync(this.root, { recursive: true })
    const staging = mkdtempSync(join(this.root, '.incoming-'))
    this.staging.add(staging)
    const jobs = new Map()
    const cancel = guid => session.send('Browser.cancelDownload', { guid }).catch(() => {})
    const trim = () => {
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
      const source = join(staging, guid)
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
          rmSync(source, { force: true })
        } catch (error) { job.entry.error += ': ' + error.message }
      }
      trim()
    }
    session.on('Browser.downloadWillBegin', ({ guid, suggestedFilename }) => {
      if (!/^[a-f\d-]{36}$/i.test(guid)) { void cancel(guid); return }
      const entry = { id: guid, filename: quota.downloadFilename(suggestedFilename), state: 'progressing', receivedBytes: 0, totalBytes: 0 }
      const history = this.history.get(id) ?? []
      this.history.set(id, history)
      history.push(entry)
      trim()
      const job = { entry, budget: 0 }
      jobs.set(guid, job)
      try {
        if (!enabled()) throw new Error('file component disabled')
        if (this.active.size >= this.limits.concurrent) throw new Error('concurrent download limit reached')
        job.budget = Math.min(this.available(), this.limits.fileBytes)
        if (!job.budget) throw new Error('download directory budget exhausted')
        job.directory = mkdtempSync(join(this.root, 'download-'))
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
      if (!job.entry.error && Math.max(receivedBytes, totalBytes) > job.budget) {
        job.entry.error = 'download exceeded its byte budget'
        void cancel(guid)
      }
      if (state !== 'inProgress') finish(guid, state === 'completed' ? undefined : state)
    })
    try {
      await session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: staging, eventsEnabled: true })
    } catch (error) {
      this.staging.delete(staging)
      rmSync(staging, { recursive: true, force: true })
      throw error
    }
    const stagingDirs = this.staging
    return {
      cancel() {
        for (const [guid, job] of jobs) {
          job.entry.error = 'file component disabled'
          void cancel(guid)
        }
      },
      dispose() {
        for (const guid of jobs.keys()) finish(guid, 'browser closed')
        stagingDirs.delete(staging)
        rmSync(staging, { recursive: true, force: true })
      },
    }
  }
}
