import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { parseBundleIndex, readBundle } from '../src/services/bundleFormat.mjs'
import { hash, maxSingleFileBytes, writeBundleGroup, writeBundleIndex } from './bundle-writer.mjs'

const json = async file => JSON.parse(await readFile(file, 'utf8'))

// A publisher maps trusted roots explicitly. A downloaded package cannot ask the
// builder to fetch an arbitrary URL or read through an escaping symlink.
async function within(directory, path) {
  const root = await realpath(directory)
  const file = await realpath(resolve(root, path))
  const name = relative(root, file)
  if (isAbsolute(name) || name.split(/[\\/]/)[0] === '..') throw Error('Outside source root: ' + path)
  return file
}

export async function packageGroups(directories) {
  const groups = []
  for (const directory of directories) {
    const pkg = await json(await within(directory, 'package.json'))
    const inputs = [
      [pkg.name, pkg.arcadia?.presentation],
      [pkg.name + '/skins', pkg.arcadiaSkins],
    ]
    if (!pkg.name || !inputs.some(([, path]) => path)) throw Error('Missing package media declarations: ' + directory)
    for (const [group, path] of inputs) {
      if (!path) continue
      const { resources } = await json(await within(directory, path))
      groups.push({ group, resources })
    }
  }
  return groups
}

// Keep definition order inside a package and URL directory. Adjacent icons in
// the catalog are likely to be requested together. Aliases share one payload.
function selection(groups) {
  const all = new Map()
  const urls = new Map()
  for (const { group, resources } of groups) {
    if (!group || !Array.isArray(resources)) throw Error('Invalid media group')
    for (const { kind, source, sha256 } of resources) {
      if (kind !== 'http' || !sha256) continue
      const url = new URL(source)
      if (!/\.(png|jpe?g|gif|webp|avif|swf)$/i.test(url.pathname)) continue
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash || !/^[a-f0-9]{64}$/.test(sha256))
        throw Error('Invalid pinned media: ' + source)
      if (urls.has(url.href) && urls.get(url.href) !== sha256) throw Error('Conflicting hashes: ' + source)
      urls.set(url.href, sha256)
      if (all.has(sha256)) continue
      const key = JSON.stringify([group, new URL('.', url).href])
      all.set(sha256, { url, key })
    }
  }
  if (!all.size) throw Error('No pinned images or SWFs in the selection')
  return all
}

async function* originals(members) {
  for (const [digest, file] of members) {
    const bytes = await readFile(file)
    if (hash(bytes) !== digest) throw Error('Original SHA-256 mismatch: ' + file)
    yield [digest, bytes]
  }
}

export async function buildDeclaredBundles(directory, groups, { cache, origins = new Map(), ranges = true } = {}) {
  const folders = new Map()
  const selected = selection(groups)
  let originalBytes = 0
  for (const [digest, { url, key }] of selected) {
    const root = origins.get(url.origin)
    if (!root && !cache) throw Error('Missing source mapping for ' + url.origin)
    const file = root ? await within(root, decodeURIComponent(url.pathname.slice(1))) : await within(cache, digest)
    const info = await stat(file)
    const { size } = info
    if (!info.isFile() || !size) throw Error('Invalid original: ' + file)
    originalBytes += size
    if (size > maxSingleFileBytes) continue
    if (!folders.has(key)) folders.set(key, [])
    folders.get(key).push([digest, file])
  }
  const index = ranges ? { formatVersion: 2, archives: {} } : { formatVersion: 1, entries: {}, sizes: {}, archives: {} }
  await mkdir(directory, { recursive: true })
  for (const members of folders.values()) {
    await writeBundleGroup(
      directory,
      originals(members),
      (archive, size, chunk) => {
        if (ranges) {
          index.archives[archive] = Object.entries(chunk).map(([digest, bytes]) => [digest, bytes.length])
        } else {
          index.archives[archive] = size
          for (const [digest, bytes] of Object.entries(chunk)) {
            index.entries[digest] = archive
            index.sizes[digest] = bytes.length
          }
        }
      },
      { omitSingletons: true },
    )
  }
  // Publish the mutable index only after every reference has been checked.
  const bytes = Buffer.from(JSON.stringify(index))
  const report = await verifyDeclaredBundles(directory, groups, bytes)
  await writeBundleIndex(directory, index, 'remote')
  return { ...report, originalBytes, directBytes: originalBytes - report.payloadBytes }
}

export async function verifyDeclaredBundles(directory, groups, input) {
  const selected = selection(groups)
  const bytes = input ?? (await readFile(join(directory, 'index.json')))
  const { entries, archives, sizes, offsets } = parseBundleIndex(bytes, 'remote')
  const seen = new Set()
  let archiveBytes = 0
  let payloadBytes = 0
  for (const [archive, length] of Object.entries(archives)) {
    const data = await readFile(join(directory, archive + '.bin'))
    if (data.length !== length || hash(data) !== archive) throw Error('Bad archive: ' + archive)
    const files = Object.entries(readBundle(data))
    if (files.length < 2) throw Error('Singleton archive: ' + archive)
    archiveBytes += length
    let folder
    for (const [digest, body] of files) {
      const item = selected.get(digest)
      if (!item || (folder && folder !== item.key)) throw Error('Unexpected archive member: ' + digest)
      folder = item.key
      if (seen.has(digest) || entries[digest] !== archive || body.length !== sizes[digest] || hash(body) !== digest)
        throw Error('Bad archive member: ' + digest)
      if (offsets && hash(data.subarray(offsets[digest], offsets[digest] + body.length)) !== digest)
        throw Error('Bad offset: ' + digest)
      seen.add(digest)
      payloadBytes += body.length
    }
  }
  if (seen.size !== Object.keys(entries).length) throw Error('Incomplete archive membership')
  return {
    selected: selected.size,
    packed: seen.size,
    direct: selected.size - seen.size,
    archives: Object.keys(archives).length,
    indexBytes: bytes.length,
    archiveBytes,
    payloadBytes,
    overheadBytes: bytes.length + archiveBytes - payloadBytes,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {
    values,
    positionals: [directory, ...inputs],
  } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: 'string', multiple: true },
      cache: { type: 'string' },
      verify: { type: 'boolean' },
      ranges: { type: 'boolean' },
    },
  })
  if (!directory || !inputs.length)
    throw Error('Usage: declared-bundles.mjs [--ranges] [--verify] [--origin URL=ROOT] [--cache DIR] OUTPUT PACKAGE...')
  const groups = await packageGroups(inputs)
  const origins = new Map()
  for (const entry of values.origin ?? []) {
    const split = entry.indexOf('=')
    const origin = entry.slice(0, split)
    if (split < 1 || new URL(origin).origin !== origin || !entry.slice(split + 1))
      throw Error('Expected --origin https://host=ROOT')
    origins.set(origin, entry.slice(split + 1))
  }
  console.log(
    values.verify
      ? await verifyDeclaredBundles(directory, groups)
      : await buildDeclaredBundles(directory, groups, { origins, cache: values.cache, ranges: !!values.ranges }),
  )
}
