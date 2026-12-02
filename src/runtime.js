import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, createReadStream, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

const { browserRuntime } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const electronRange = browserRuntime.range
const { version, checksums } = browserRuntime
export { version as managedVersion }

function installRoot() {
  return resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), 'browser-use', 'runtimes', version, process.platform + '-' + process.arch)
}

function binaryName() {
  if (process.platform === 'darwin') return 'Electron.app/Contents/MacOS/Electron'
  return process.platform === 'win32' ? 'electron.exe' : 'electron'
}

// Record the shipped files and symlinks, ignoring unrelated files added after installation.
// Only cold starts pay for this metadata check. Archive bytes are hashed during installation.
function fileEntry(path) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return readlinkSync(path)
  if (stat.isFile()) return [stat.size, stat.mode & 0o111]
  throw new Error('Unexpected Electron resource type at ' + path)
}

function inventory(dir, prefix = '') {
  const entries = {}
  for (const item of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const key = prefix + item.name
    if (item.isDirectory()) Object.assign(entries, inventory(dir, key + '/'))
    else entries[key] = fileEntry(join(dir, key))
  }
  return entries
}

function checkBinary(dist) {
  if (readFileSync(join(dist, 'version'), 'utf8').trim().replace(/^v/, '') !== version) throw new Error('Wrong version in extracted Electron distribution')
  const binary = join(dist, binaryName())
  accessSync(binary, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
  return binary
}

export function findManagedRuntime(exclude) {
  const root = installRoot()
  let names
  try { names = readdirSync(root) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  for (const name of names.filter(name => /^ready-\d+-[a-f\d-]+$/.test(name)).sort().reverse()) {
    const generation = join(root, name)
    const dist = join(generation, 'dist')
    if (join(dist, binaryName()) === exclude) continue
    try {
      const binary = checkBinary(dist)
      const receipt = JSON.parse(readFileSync(join(generation, 'receipt.json'), 'utf8'))
      if (receipt.sha256 !== checksums[archiveName()] || !Object.hasOwn(receipt.files, binaryName()) || !Object.hasOwn(receipt.files, 'version')) continue
      const intact = Object.entries(receipt.files).every(([path, expected]) => {
        if (path.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) return false
        const actual = fileEntry(join(dist, path))
        return Array.isArray(actual) ? actual[0] === expected[0] && actual[1] === expected[1] : actual === expected
      })
      if (intact) return binary
    } catch { /* A partial or damaged generation can be replaced after user approval. */ }
  }
  return null
}

function archiveName() {
  return 'electron-v' + version + '-' + process.platform + '-' + process.arch + '.zip'
}

// @electron/get keys its cache by download URL. A verified archive from another
// mirror is equally usable offline; only consider the pinned platform filename.
function cachedFiles(filename) {
  let root = process.env.electron_config_cache
  if (!root) {
    if (process.platform === 'darwin') root = join(homedir(), 'Library', 'Caches', 'electron')
    else if (process.platform === 'win32') root = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'electron', 'Cache')
    else root = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'electron')
  }
  try {
    const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
    return ['', ...dirs.map(entry => entry.name)].map(dir => join(root, dir, filename)).filter(path => statSync(path, { throwIfNoEntry: false })?.isFile())
  } catch { return [] }
}

export function runtimeInstallPlan() {
  const filename = archiveName()
  if (!checksums[filename]) throw new Error('No managed Electron ' + version + ' distribution for ' + process.platform + '/' + process.arch)
  const base = process.env.ELECTRON_MIRROR || 'https://github.com/electron/electron/releases/download/'
  const directory = (process.env.ELECTRON_CUSTOM_DIR || 'v' + version).replace('{{ version }}', version)
  const url = new URL(directory + '/' + filename, base.replace(/\/?$/, '/'))
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Electron download source must be an HTTPS URL without credentials')
  return { version, filename, sha256: checksums[filename], cachedFiles: cachedFiles(filename), url: url.href, root: installRoot() }
}

async function cachedArchive(plan, signal) {
  const { downloadArtifact } = await import('@electron/get')
  return downloadArtifact({
    version, platform: process.platform, arch: process.arch, artifactName: 'electron',
    checksums: { [plan.filename]: plan.sha256 }, cacheRoot: process.env.electron_config_cache,
    mirrorOptions: { resolveAssetURL: () => plan.url }, downloadOptions: { signal, quiet: true },
  })
}

async function extractArchive(archive, dist) {
  // DSH's signed macOS Node cannot load native addons signed by another team.
  const { default: extract } = await import('extract-zip')
  await extract(archive, { dir: dist })
}

async function copyVerified(source, archive, expected, signal) {
  signal.throwIfAborted()
  await copyFile(source, archive, constants.COPYFILE_FICLONE)
  const hash = createHash('sha256')
  await pipeline(createReadStream(archive), hash, { signal })
  return hash.digest('hex') === expected
}

export async function installManagedRuntime(plan, signal, exclude, { getArchive = cachedArchive, extract = extractArchive } = {}) {
  signal.throwIfAborted()
  const existing = findManagedRuntime(exclude)
  if (existing) return existing
  await mkdir(plan.root, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(plan.root, '.install-'))
  try {
    const archive = join(stage, 'electron.zip')
    // Extract the private, verified copy even if the shared cache changes concurrently.
    let verified = false
    for (const cached of plan.cachedFiles) {
      try { verified = await copyVerified(cached, archive, plan.sha256, signal) } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error
      }
      if (verified) break
    }
    if (!verified) {
      const cached = await getArchive(plan, signal)
      if (!await copyVerified(cached, archive, plan.sha256, signal)) throw new Error('Electron archive SHA-256 mismatch: ' + plan.filename)
    }
    const dist = join(stage, 'dist')
    await mkdir(dist)
    await extract(archive, dist)
    signal.throwIfAborted()
    checkBinary(dist)
    const files = inventory(dist)
    await writeFile(join(stage, 'receipt.json'), JSON.stringify({ sha256: plan.sha256, files }))
    await rm(archive)
    const concurrent = findManagedRuntime(exclude)
    signal.throwIfAborted()
    if (concurrent) return concurrent
    const generation = join(plan.root, 'ready-' + Date.now() + '-' + randomUUID())
    await rename(stage, generation)
    return join(generation, 'dist', binaryName())
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
