import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { unpackTar } from 'modern-tar'
import { parse } from 'yaml'

const scope = '@arcadia-eternity/'
const base = scope + 'data-pack-base'
const environments = ['environment-default', 'environment-training-120', 'environment-random-battle']
const registry = 'https://registry.npmjs.org/'
const mib = 1024 * 1024
const lockPath = new URL('../official.lock.json', import.meta.url)
const selectionPath = new URL('../.cache/selection.json', import.meta.url)

function tarball({ name, version }) {
  assert.match(name, /^@arcadia-eternity\/[a-z0-9-]+$/)
  assert.match(version, /^\d+\.\d+\.\d+$/, 'Expected an exact release version')
  return registry + name + '/-/' + name.slice(scope.length) + '-' + version + '.tgz'
}

async function download(url, maxBytes) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(45_000) })
      if (!response.ok) throw Error('HTTP ' + response.status + ' ' + url)
      const chunks = []
      let bytes = 0
      for await (const chunk of response.body) {
        bytes += chunk.length
        assert(bytes <= maxBytes, 'Oversized npm response ' + url)
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    } catch (error) {
      if (attempt >= 2 || error instanceof assert.AssertionError) throw error
      await delay(1000 * (attempt + 1))
    }
  }
}

// Only the lock update consults registry metadata. Selection uses immutable archives.
async function published(name, version) {
  const expected = tarball({ name, version })
  const pkg = JSON.parse(await download(registry + name + '/' + version, 2 * mib))
  assert(pkg.name === name && pkg.version === version && !pkg.deprecated, 'Invalid npm release ' + name)
  assert.equal(pkg.dist.tarball, expected)
  assert.match(pkg.dist.integrity, /^sha512-[a-zA-Z0-9+/]{86}==$/)
  return { name, version, integrity: pkg.dist.integrity, dependencies: pkg.dependencies }
}

async function lock(directory) {
  // Resolve once. Uncommitted manifests and changes to HEAD during a run cannot mix releases.
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', maxBuffer: 8 * mib })
  const commit = git('rev-parse', '--verify', 'HEAD^{commit}').trim()
  const show = path => git('show', commit + ':' + path)
  const releases = JSON.parse(show('packs/bundled-releases.json'))
  const workspace = parse(show('pnpm-lock.yaml')).packages
  const expedition = JSON.parse(show('packages/expedition/standard-packages.json'))
  const version = dir => {
    const tag = releases['packs/' + dir]
    const name = dir === 'base' ? 'data-pack-base' : dir
    assert(tag?.startsWith(name + '-v'), 'Invalid release for ' + dir)
    return tag.slice(name.length + 2)
  }
  const basePackage = await published(base, version('base'))
  const recipes = await Promise.all(environments.map(dir => published(scope + dir, version(dir))))
  const pins = new Map()
  const add = pin => {
    const key = pin.name + '@' + pin.version
    assert.equal(pin.name, scope + pin.namespace)
    assert.match(pin.namespace, /^[a-z0-9-]+-community$/)
    assert.match(pin.integrity, /^sha512-[a-zA-Z0-9+/]{86}==$/)
    if (pins.has(key)) assert.equal(pins.get(key).integrity, pin.integrity)
    else pins.set(key, pin)
  }
  for (const { dependencies } of recipes) {
    assert.equal(dependencies[base], basePackage.version)
    for (const [name, version] of Object.entries(dependencies)) {
      if (name === base) continue
      const integrity = workspace[name + '@' + version]?.resolution.integrity
      add({ name, version, namespace: name.slice(scope.length), integrity })
    }
  }
  assert.equal(expedition.base.name, base)
  for (const { name, version, namespace, resolved, integrity } of expedition.extensions) {
    // pack-phantom.mjs embeds all six resources as files. It has no HTTP media.
    if (name === scope + 'expedition-phantom' && resolved === 'file:expedition-phantom.tgz') continue
    assert.equal(resolved, tarball({ name, version }))
    add({ name, version, namespace, integrity })
  }
  const packages = [{ name: base, namespace: 'base', version: basePackage.version, integrity: basePackage.integrity }]
  for (const pin of pins.values()) {
    const pkg = await published(pin.name, pin.version)
    assert.equal(pkg.integrity, pin.integrity, 'Release integrity mismatch for ' + pin.name)
    packages.push(pin)
  }
  // Persist only the missing image and SWF pins of older expedition packages.
  for (const { namespace, version } of expedition.extensions) {
    const pin = pins.get(scope + namespace + '@' + version)
    if (!pin) continue
    if (!Object.keys(expedition.media ?? {}).some(key => key.startsWith(namespace + ':'))) continue
    const manifest = await readPackage(pin)
    for (const row of manifest.presentation) {
      if (!eligible(row) || row.sha256) continue
      const digest = expedition.media[namespace + ':' + row.id]
      assert.match(digest, /^[a-f0-9]{64}$/)
      pin.media ??= {}
      pin.media[row.id] = digest
    }
  }
  return { formatVersion: 1, commit, releases, environments: recipes, packages }
}

// Keep the first source revision that selected these bytes. Unrelated upstream
// commits should not invalidate the cache or trigger a new deployment.
export function changed(previous, next) {
  return !previous || !isDeepStrictEqual({ ...previous, commit: next.commit }, next)
}

async function readPackage(pin, fetchBytes = download) {
  const bytes = await fetchBytes(tarball(pin), 32 * mib)
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), pin.integrity, pin.name)
  const archive = gunzipSync(bytes, { maxOutputLength: 64 * mib })
  const files = new Map()
  const entries = await unpackTar(archive, {
    strict: true,
    filter: header => header.name.endsWith('.json'),
  })
  for (const { header, data } of entries) {
    assert(header.type === 'file' && data && !files.has(header.name), 'Invalid JSON entry ' + header.name)
    files.set(header.name, data)
  }
  const json = path => {
    assert.match(path, /^(?:[a-z0-9_-]+\/)*[a-z0-9_.-]+\.json$/i)
    const data = files.get('package/' + path)
    assert(data && data.length <= 16 * mib, 'Missing or oversized manifest ' + path)
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  }
  const pkg = json('package.json')
  assert.equal(pkg.name, pin.name)
  assert.equal(pkg.version, pin.version)
  assert.equal(pkg.arcadia.namespace, pin.namespace)
  return {
    presentation: json(pkg.arcadia.presentation).resources,
    skins: pkg.arcadiaSkins ? json(pkg.arcadiaSkins).resources : [],
  }
}

function eligible(row) {
  return row.kind === 'http' && /^https:\/\/seer2(?:-pet)?-resource\.yuuinih\.com\/[\w/-]+\.(png|swf)$/.test(row.source)
}

export async function select(lock, fetchBytes) {
  assert.equal(lock.formatVersion, 1)
  const seen = new Map()
  const groups = []
  for (const pin of lock.packages) {
    const { presentation, skins } = await readPackage(pin, fetchBytes)
    for (const [group, rows] of [
      [pin.namespace, presentation],
      [pin.namespace + '/skins', skins],
    ]) {
      const resources = []
      for (const row of rows) {
        if (!eligible(row)) continue
        const { source, mime } = row
        const sha256 = row.sha256 ?? pin.media?.[row.id]
        assert.match(sha256, /^[a-f0-9]{64}$/, 'Missing SHA-256 for ' + source)
        if (seen.has(source)) {
          assert.equal(seen.get(source), sha256, 'Conflicting hashes for ' + source)
          continue
        }
        seen.set(source, sha256)
        resources.push({ kind: 'http', source, sha256, ...(mime && { mime }) })
      }
      if (resources.length) groups.push({ group, resources })
    }
  }
  assert(seen.size > 0, 'Empty official selection')
  return groups
}

async function save(path, value) {
  await mkdir(new URL('.', path), { recursive: true })
  const temporary = new URL(path.href + '.' + process.pid + '.tmp')
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n')
  await rename(temporary, path)
}

if (import.meta.main) {
  const [, , command, directory] = process.argv
  if (command === 'lock' && directory) {
    const updated = await lock(directory)
    const previous = await readFile(lockPath, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (changed(previous, updated)) {
      await save(lockPath, updated)
      console.log(updated.commit, updated.packages.length, 'locked packages')
    } else console.log('Release selection unchanged at', previous.commit)
  } else if (command === 'select' && !directory) {
    const groups = await select(JSON.parse(await readFile(lockPath)))
    await save(selectionPath, groups)
    const rows = groups.flatMap(group => group.resources)
    console.log(rows.length, 'declared URLs,', new Set(rows.map(row => row.sha256)).size, 'unique digests')
  } else throw Error('Usage: node scripts/official.mjs lock PATH_TO_ARCADIA | select')
}
