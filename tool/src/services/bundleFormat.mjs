// Browser and Node share the same wire limits. Only the trusted application
// can opt into the older, digest-pinned embedded index.
export const BUNDLE_MAX_BYTES = 4 * 1024 * 1024
export const BUNDLE_MAX_ITEMS = 4096
export const BUNDLE_LOCAL_HEADER_BYTES = 30 + 64
const centralHeaderBytes = 46 + 64
export const bundleSize = (payload, count) => 22 + payload + count * (BUNDLE_LOCAL_HEADER_BYTES + centralHeaderBytes)
const maxIndexItems = 24000
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const dictionary = value => !!value && typeof value === 'object' && !Array.isArray(value)
const boundedSize = value => Number.isSafeInteger(value) && value > 0 && value <= BUNDLE_MAX_BYTES
const decoder = new TextDecoder('utf-8', { fatal: true })

function check(condition) {
  if (!condition) throw Error('资源分片格式无效')
}

// v2 records the physical order of the same stored ZIP entries. Derive all
// ranges locally instead of accepting arbitrary offsets from the mirror.
function orderedIndex(doc) {
  check(dictionary(doc.archives) && Object.keys(doc).length === 2)
  const entries = {},
    sizes = {},
    archives = {},
    offsets = {}
  let count = 0
  for (const [archive, members] of Object.entries(doc.archives)) {
    check(digest(archive) && Array.isArray(members) && members.length > 0 && members.length <= BUNDLE_MAX_ITEMS)
    count += members.length
    check(count <= maxIndexItems)
    let payload = 0
    for (const [i, member] of members.entries()) {
      check(Array.isArray(member) && member.length === 2)
      const [key, size] = member
      check(digest(key) && !Object.hasOwn(entries, key) && boundedSize(size))
      entries[key] = archive
      sizes[key] = size
      offsets[key] = payload + (i + 1) * BUNDLE_LOCAL_HEADER_BYTES
      payload += size
    }
    archives[archive] = bundleSize(payload, members.length)
    check(boundedSize(archives[archive]))
  }
  return { entries, sizes, archives, offsets, preloadArchives: [] }
}

export function parseBundleIndex(bytes, kind) {
  check(boundedSize(bytes.byteLength))
  const doc = JSON.parse(decoder.decode(bytes))
  check(dictionary(doc))
  if (kind === 'remote' && doc.formatVersion === 2) return orderedIndex(doc)
  check(dictionary(doc.entries))
  const { entries } = doc
  const keys = Object.keys(entries)
  check(keys.length <= maxIndexItems)
  for (const key of keys) check(digest(key) && digest(entries[key]))
  if (kind === 'embedded') {
    const { preloadArchives = [] } = doc
    check(Array.isArray(preloadArchives) && preloadArchives.length <= maxIndexItems && preloadArchives.every(digest))
    return { entries, sizes: {}, archives: {}, preloadArchives }
  }

  const { sizes, archives } = doc
  check(kind === 'remote' && doc.formatVersion === 1 && Object.keys(doc).length === 4)
  check(dictionary(sizes) && dictionary(archives))
  check(Object.keys(sizes).length === keys.length && Object.keys(archives).length <= maxIndexItems)
  for (const [hash, size] of Object.entries(archives)) check(digest(hash) && boundedSize(size))
  for (const key of keys) check(boundedSize(sizes[key]) && Object.hasOwn(archives, entries[key]))
  return { entries, sizes, archives, preloadArchives: [] }
}

// Flat ZIP with stored entries, no extensions, comments or data descriptors.
// Reject unsupported layouts before copying bytes. Callers verify the whole
// archive digest, and remote originals are also verified per requested entry.
export function readBundle(bytes) {
  const end = bytes.byteLength - 22
  check(end >= 0 && bytes.byteLength <= BUNDLE_MAX_BYTES)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = at => view.getUint16(at, true)
  const u32 = at => view.getUint32(at, true)
  const count = u16(end + 10)
  const directory = u32(end + 16)
  check(u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0)
  check(count > 0 && count <= BUNDLE_MAX_ITEMS && count === u16(end + 8))
  check(directory + u32(end + 12) === end && directory + count * centralHeaderBytes === end)

  const files = Object.create(null)
  let local = 0
  for (let central = directory; central < end; central += centralHeaderBytes) {
    check(u32(central) === 0x02014b50 && u32(central + 42) === local)
    check(u16(central + 32) === 0 && u16(central + 34) === 0)
    check(local + BUNDLE_LOCAL_HEADER_BYTES <= directory && u32(local) === 0x04034b50)
    // The 26 bytes from "version needed" to "extra field length" match
    // across both headers, including sizes, method, flags and CRC.
    for (let i = 0; i < 26; i++) check(bytes[local + 4 + i] === bytes[central + 6 + i])
    check((u16(local + 6) & ~0x0800) === 0 && u16(local + 8) === 0)
    check(u16(local + 26) === 64 && u16(local + 28) === 0)
    const size = u32(local + 18)
    const start = local + BUNDLE_LOCAL_HEADER_BYTES
    check(size > 0 && size === u32(local + 22) && start + size <= directory)
    const name = bytes.subarray(local + 30, start)
    check(name.every((value, i) => value === bytes[central + 46 + i]))
    const key = decoder.decode(name)
    check(digest(key) && !Object.hasOwn(files, key))
    // Do not pin the entire transport buffer when one item enters the cache.
    files[key] = new Uint8Array(bytes.subarray(start, start + size))
    local = start + size
  }
  check(local === directory)
  return files
}
