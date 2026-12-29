import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const upstreams = [
  {
    prefix: 'https://seer2-resource.yuuinih.com/',
    folder: 'resource',
    repository: 'seer2-resource',
    revision: 'd9743371516b9db329850b729a10911ef43983ae',
    path: /^(?:png\/(?:[\w-]+\/)*[\w-]+\.(?:png|jpe?g|webp)|(?:fight|vfx)\/(?:[\w-]+\/)*[\w-]+\.swf)$/,
  },
  {
    prefix: 'https://seer2-pet-resource.yuuinih.com/',
    folder: 'pet',
    repository: 'seer2-pet-preview',
    revision: '6d43cf4a7aaabd90e6ebee88c3cba67a4fdb4ff3',
    path: /^public\/fight\/[\w-]+\.swf$/,
  },
]

function declarations(rows) {
  const unique = new Map()
  for (const { source, sha256 } of rows) {
    const host = typeof source === 'string' && upstreams.find(item => source.startsWith(item.prefix))
    // Paths are also literal, anchored sparse-checkout patterns. No globs, escapes or dot segments.
    if (!host || source.length > 2048 || !host.path.test(source.slice(host.prefix.length)))
      throw Error('Unsupported official media URL: ' + source)
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))
      throw Error('Missing or invalid SHA-256: ' + source)
    if (unique.has(sha256)) continue
    const path = source.slice(host.prefix.length)
    const limit = (path.endsWith('.swf') ? 16 : 64) * 1024 * 1024
    unique.set(sha256, { source, sha256, host, path, limit })
  }
  return [...unique.values()]
}

const matches = (bytes, row) =>
  bytes.length > 0 && bytes.length <= row.limit && createHash('sha256').update(bytes).digest('hex') === row.sha256

async function local(file, row) {
  try {
    if ((await realpath(file)) !== file) return // Never follow a symlink out of an input tree.
    const info = await stat(file)
    if (!info.isFile() || !info.size || info.size > row.limit) return
    const bytes = await readFile(file)
    if (matches(bytes, row)) return bytes
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function save(cache, row, bytes) {
  const file = join(cache, row.sha256)
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, bytes, { flag: 'wx' })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

// Fetch the pinned tree without blobs. Git can then fetch all missing declared blobs in one batch.
async function checkout(root, host, paths) {
  const run = (...args) => promisify(execFile)('git', args, { cwd: root, timeout: 300_000 })
  await run('init', '--quiet')
  await run('remote', 'add', 'origin', 'https://github.com/arcadia-eternity/' + host.repository + '.git')
  await run('fetch', '--quiet', '--no-tags', '--filter=blob:none', '--depth=1', 'origin', host.revision)
  await mkdir(join(root, '.git/info'), { recursive: true })
  await writeFile(join(root, '.git/info/sparse-checkout'), paths.map(path => '/' + path + '\n').join(''))
  await run(
    '-c',
    'core.sparseCheckout=true',
    '-c',
    'core.sparseCheckoutCone=false',
    '-c',
    'core.autocrlf=false',
    'checkout',
    '--quiet',
    '--detach',
    'FETCH_HEAD',
  )
}

async function download(row) {
  const response = await fetch(row.source, {
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status !== 200 || !response.body) throw Error('HTTP ' + response.status + ': ' + row.source)
  let size = 0
  const chunks = []
  for await (const part of response.body) {
    size += part.length
    if (size > row.limit) throw Error('Oversized official media: ' + row.source)
    chunks.push(part)
  }
  const bytes = Buffer.concat(chunks)
  if (!matches(bytes, row)) throw Error('Official media SHA-256 mismatch: ' + row.source)
  return bytes
}

export async function materialize(rows, { cache = '.cache/originals', mirror, git = true } = {}) {
  const files = declarations(rows)
  const totals = { files: files.length, cached: 0, mirrored: 0, git: 0, cdn: 0 }
  await mkdir(cache, { recursive: true })
  cache = await realpath(cache)
  if (mirror) mirror = await realpath(mirror)
  const missing = []
  for (const row of files) {
    if (await local(join(cache, row.sha256), row)) {
      totals.cached++
      continue
    }
    const bytes =
      mirror &&
      ((await local(join(mirror, row.host.folder, row.path), row)) ??
        (await local(join(mirror, 'toy-offline-v1', row.sha256), row)))
    if (!bytes) missing.push(row)
    else {
      await save(cache, row, bytes)
      totals.mirrored++
    }
  }

  for (const host of upstreams) {
    const pending = missing.filter(row => row.host === host)
    if (!pending.length) continue
    const root = git && (await mkdtemp(join(await realpath(tmpdir()), 'official-media-')))
    try {
      // A failed Git transport must not turn a cold build into thousands of CDN requests.
      if (root)
        await checkout(
          root,
          host,
          pending.map(row => row.path),
        )
      for (const row of pending) {
        // New or revised declarations may be ahead of the pinned snapshot.
        const bytes = root && (await local(join(root, row.path), row))
        await save(cache, row, bytes || (await download(row)))
        totals[bytes ? 'git' : 'cdn']++
      }
    } finally {
      if (root) await rm(root, { recursive: true, force: true })
    }
  }
  return totals
}
