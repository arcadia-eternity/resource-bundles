import { createHash, randomUUID } from 'node:crypto'
import { writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { BUNDLE_MAX_BYTES, BUNDLE_MAX_ITEMS, bundleSize, parseBundleIndex } from '../src/services/bundleFormat.mjs'

export const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export const maxSingleFileBytes = BUNDLE_MAX_BYTES - bundleSize(0, 1)

export async function writeBundleGroup(directory, entries, onChunk, { omitSingletons = false } = {}) {
  let chunk = {}
  let size = 0
  let count = 0
  async function flush() {
    if (omitSingletons && count === 1) {
      chunk = {}
      size = count = 0
      return
    }
    const bytes = zipSync(chunk, { level: 0, mtime: new Date(2000, 0, 1) })
    if (bytes.length > BUNDLE_MAX_BYTES) throw Error('Media chunk exceeds runtime limit')
    const digest = hash(bytes)
    await writeFile(join(directory, digest + '.bin'), bytes)
    onChunk(digest, bytes.length, chunk)
    chunk = {}
    size = count = 0
  }
  for await (const [key, bytes] of entries) {
    if (!bytes.length || bytes.length > maxSingleFileBytes) throw Error('Invalid media size: ' + key)
    const nextSize = size + bytes.length
    if (
      count &&
      (nextSize > 1800000 || count >= BUNDLE_MAX_ITEMS || bundleSize(nextSize, count + 1) > BUNDLE_MAX_BYTES)
    )
      await flush()
    chunk[key] = bytes
    size += bytes.length
    count++
  }
  if (count) await flush()
}

export async function writeBundleIndex(directory, index, kind) {
  const bytes = Buffer.from(JSON.stringify(index))
  parseBundleIndex(bytes, kind)
  const temporary = join(directory, 'index-' + randomUUID() + '.tmp')
  try {
    await writeFile(temporary, bytes)
    await rename(temporary, join(directory, 'index.json'))
  } finally {
    await rm(temporary, { force: true })
  }
  return hash(bytes)
}
