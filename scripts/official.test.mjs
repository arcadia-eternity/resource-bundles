import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { packTar } from 'modern-tar'
import { changed, select } from './official.mjs'

const origin = 'https://seer2-resource.yuuinih.com/'
const sha256 = '7'.repeat(64)
const icon = { kind: 'http', source: origin + 'png/petIcon/1.png', sha256 }
const fight = {
  kind: 'http',
  source: 'https://seer2-pet-resource.yuuinih.com/public/fight/1.swf',
  sha256: 'a'.repeat(64),
}

async function fixture(resources, skins = []) {
  const pkg = {
    name: '@arcadia-eternity/data-pack-base',
    version: '1.2.3',
    arcadia: { namespace: 'base', presentation: 'dist/presentation.json' },
    arcadiaSkins: 'skins.json',
    scripts: { install: 'exit 1' },
  }
  const files = {
    'package.json': JSON.stringify(pkg),
    'dist/presentation.json': JSON.stringify({ resources }),
    'skins.json': JSON.stringify({ resources: skins }),
    'dist/effects.js': 'throw Error("Never execute author code")',
  }
  const bytes = gzipSync(
    await packTar(
      Object.entries(files).map(([name, body]) => ({
        header: { name: 'package/' + name, type: 'file', size: Buffer.byteLength(body) },
        body,
      })),
    ),
  )
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const pin = { name: pkg.name, namespace: pkg.arcadia.namespace, version: pkg.version, integrity }
  const lock = { formatVersion: 1, packages: [pin] }
  const run = () =>
    select(lock, async url => {
      assert.equal(url, 'https://registry.npmjs.org/@arcadia-eternity/data-pack-base/-/data-pack-base-1.2.3.tgz')
      return bytes
    })
  return { pin, run }
}

test('uses only declared official PNG/SWF URLs, including skins and alternate URLs for the same bytes', async () => {
  const alias = { ...icon, source: origin + 'png/petIcon/2.png' }
  const { run } = await fixture(
    [
      icon,
      alias,
      { ...icon, kind: 'file', source: 'icon.png' },
      { ...icon, source: origin + 'sound/1.mp3' },
      { ...icon, source: 'https://seer2-resource.yuuinih.com.invalid/1.png' },
      { ...icon, source: 'http://seer2-resource.yuuinih.com/1.png' },
      { ...icon, source: origin + '1.swf?fake=.png' },
    ],
    [icon, fight],
  )
  assert.deepEqual(await run(), [
    { group: 'base', resources: [icon, alias] },
    { group: 'base/skins', resources: [fight] },
  ])
})

test('only package-local release pins may fill missing media hashes', async () => {
  const { pin, run } = await fixture([{ ...icon, id: 'pet', sha256: undefined }])
  await assert.rejects(run, /Missing SHA-256/)
  pin.media = { pet: sha256 }
  assert.deepEqual(await run(), [{ group: 'base', resources: [icon] }])
})

test('rejects conflicts and tampering before accepting selection', async () => {
  const { pin, run } = await fixture([icon], [{ ...icon, sha256: fight.sha256 }])
  await assert.rejects(run, /Conflicting hashes/)
  pin.integrity = 'sha512-corrupt'
  await assert.rejects(run, /data-pack-base/)
  pin.version = 'latest'
  await assert.rejects(run, /exact release version/)
})

test('updating a lock ignores unrelated commits but detects new content pins', async () => {
  const current = JSON.parse(await readFile(new URL('../official.lock.json', import.meta.url)))
  const candidate = structuredClone(current)
  candidate.commit = 'b'.repeat(40)
  assert.equal(changed(undefined, candidate), true)
  assert.equal(changed(current, candidate), false)
  candidate.packages[0].version = '8.0.0'
  assert.equal(changed(current, candidate), true)
})
