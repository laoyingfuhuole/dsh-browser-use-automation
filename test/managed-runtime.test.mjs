import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-managed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const oldCache = process.env.electron_config_cache
  process.env.electron_config_cache = join(root, 'cache')
  t.after(() => { if (oldCache === undefined) delete process.env.electron_config_cache; else process.env.electron_config_cache = oldCache })
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  t.after(() => { if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before })
  const src = join(root, 'src', 'runtime.js')
  mkdirSync(dirname(src))
  copyFileSync(new URL('../src/runtime.js', import.meta.url), src)
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const name = 'electron-v' + pkg.browserRuntime.version + '-' + process.platform + '-' + process.arch + '.zip'
  const archive = join(root, 'cached.zip')
  const bytes = 'fixture archive'
  pkg.browserRuntime.checksums[name] = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
  writeFileSync(archive, bytes)
  const { findManagedRuntime, installManagedRuntime, runtimeInstallPlan } = await import(pathToFileURL(src))
  const plan = runtimeInstallPlan()
  const controller = new AbortController()
  const binaryName = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron'
  let extracts = 0
  const deps = {
    getArchive: async () => archive,
    async extract(privateCopy, dist) {
      assert.notEqual(privateCopy, archive)
      assert.equal(readFileSync(privateCopy, 'utf8'), bytes)
      extracts++
      mkdirSync(dirname(join(dist, binaryName)), { recursive: true })
      writeFileSync(join(dist, binaryName), 'binary', { mode: 0o755 })
      writeFileSync(join(dist, 'version'), plan.version)
      writeFileSync(join(dist, 'icudtl.dat'), 'data')
    },
  }
  const install = (options = deps) => installManagedRuntime(plan, controller.signal, undefined, options)
  return { plan, bytes, archive, binaryName, deps, controller, install, runtimeInstallPlan, installManagedRuntime, findManagedRuntime, extracts: () => extracts }
}

test('managed distribution survives profile replacement and repairs a missing resource without replacing a running generation', async t => {
  const h = await fixture(t)
  const binary = await h.install()
  mkdirSync(join(process.env.DSH_HOME, 'profiles', 'desktop', 'node_modules'), { recursive: true })
  rmSync(join(process.env.DSH_HOME, 'profiles'), { recursive: true })
  assert.equal(h.findManagedRuntime(), binary)
  assert.equal(await h.install(), binary)
  assert.equal(h.extracts(), 1)
  rmSync(join(binary.slice(0, -h.binaryName.length), 'icudtl.dat'))
  assert.equal(h.findManagedRuntime(), null)
  const repaired = await h.install()
  assert.notEqual(repaired, binary)
  assert.ok(existsSync(binary))
  assert.equal(h.findManagedRuntime(), repaired)
  assert.equal(h.extracts(), 2)
})

test('a corrupt archive is rejected before extraction and leaves no published runtime', async t => {
  const h = await fixture(t)
  writeFileSync(h.archive, 'wrong bytes')
  await assert.rejects(h.install(), /SHA-256 mismatch/)
  assert.equal(h.extracts(), 0)
  assert.deepEqual(readdirSync(h.plan.root), [])
  writeFileSync(h.archive, h.bytes)
  assert.equal(await h.install(), h.findManagedRuntime())
})

test('failed extraction and cancellation during extraction clean staging without publishing', async t => {
  const h = await fixture(t)
  await assert.rejects(h.install({ ...h.deps, extract: async () => { throw new Error('disk full') } }), /disk full/)
  await assert.rejects(h.install({ ...h.deps, extract: async (...args) => { await h.deps.extract(...args); h.controller.abort() } }), /abort/i)
  assert.deepEqual(readdirSync(h.plan.root), [])
  assert.equal(h.findManagedRuntime(), null)
})

test('the approval plan finds an existing mirror cache and setup downloads only if its bytes fail verification', async t => {
  const h = await fixture(t)
  const directory = join(process.env.electron_config_cache, 'a'.repeat(64))
  mkdirSync(directory, { recursive: true })
  const cached = join(directory, h.plan.filename)
  writeFileSync(cached, h.bytes)
  const plan = h.runtimeInstallPlan()
  assert.deepEqual(plan.cachedFiles, [cached])
  let downloads = 0
  const deps = { ...h.deps, getArchive: async () => { downloads++; return h.archive } }
  await h.installManagedRuntime(plan, h.controller.signal, undefined, deps)
  assert.equal(downloads, 0)
  rmSync(plan.root, { recursive: true })
  writeFileSync(cached, 'damaged')
  await h.installManagedRuntime(plan, h.controller.signal, undefined, deps)
  assert.equal(downloads, 1)
})
