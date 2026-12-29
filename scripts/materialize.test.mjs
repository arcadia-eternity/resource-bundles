import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { materialize } from './materialize.mjs'

const resource = 'https://seer2-resource.yuuinih.com/'
const pet = 'https://seer2-pet-resource.yuuinih.com/'
const row = (source, body) => ({ source, sha256: createHash('sha256').update(body).digest('hex') })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'materialize-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cache = join(root, 'cache')
  const mirror = join(root, 'mirror')
  const put = async (directory, path, body) => {
    const file = join(directory, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, body)
  }
  return { cache, mirror, put }
}

test('checks every declaration before I/O, including aliases of a known digest', async t => {
  const { cache } = await fixture(t)
  const image = row(resource + 'png/pet/3.png', 'image')
  for (const source of [
    'http://seer2-resource.yuuinih.com/png/3.png',
    'https://seer2-resource.yuuinih.com@example.com/png/3.png',
    'https://seer2-resource.yuuinih.com.example.com/png/3.png',
    'https://user@seer2-resource.yuuinih.com/png/3.png',
    resource + 'png/../3.png',
    resource + 'png/%2e%2e/3.png',
    resource + 'png/a\\3.png',
    resource + 'png/a.png#x',
    resource + 'png/3.png?token=1',
    resource + 'png/3.png\n/music/*',
    resource + 'png/*.png',
    resource + 'png/3.mp3',
    resource + 'music/3.png',
    resource + 'public/fight/3.swf',
    pet + 'png/3.png',
    pet + 'public/fight/3.swf/extra',
  ]) {
    await assert.rejects(materialize([image, { ...image, source }], { cache }), /Unsupported official media/)
  }
  for (const sha256 of [undefined, 'a'.repeat(63), 'A'.repeat(64), '../cache']) {
    await assert.rejects(materialize([{ ...image, sha256 }], { cache }), /invalid SHA-256/)
  }
  await assert.rejects(readdir(cache), { code: 'ENOENT' })
})

test('reuses only declared, hash-verified originals and repairs corrupt local entries', async t => {
  const { cache, mirror, put } = await fixture(t)
  const image = row(resource + 'png/pet/3.png', 'image')
  const icon = row(resource + 'png/petIcon/3.png', 'icon')
  const animation = row(pet + 'public/fight/3.swf', 'animation')
  const assets = [image, icon, animation, row(resource + 'png/pet/5.png', 'image')]
  await put(cache, image.sha256, 'broken')
  await put(mirror, 'resource/png/pet/3.png', 'image')
  await put(mirror, 'resource/png/pet/4.png', 'undeclared')
  await put(mirror, 'resource/png/petIcon/3.png', 'wrong')
  await put(mirror, 'toy-offline-v1/' + icon.sha256, 'icon')
  await put(mirror, 'pet/public/fight/3.swf', 'animation')
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network request'))
  assert.deepEqual(await materialize(assets, { cache, mirror, git: false }), {
    files: 3,
    cached: 0,
    mirrored: 3,
    git: 0,
    cdn: 0,
  })
  assert.deepEqual((await readdir(cache)).sort(), [image.sha256, icon.sha256, animation.sha256].sort())
  assert.equal((await materialize(assets, { cache, git: false })).cached, 3)
})

test('uses the exact declared HTTPS URL and verifies the replacement for a stale cache', async t => {
  const { cache, put } = await fixture(t)
  const asset = row(resource + 'fight/' + 'a'.repeat(64) + '/2999.swf', 'animation')
  await put(cache, asset.sha256, 'stale')
  t.mock.method(globalThis, 'fetch', async (source, options) => {
    assert.equal(source, asset.source)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert(options.signal instanceof AbortSignal)
    return new Response('animation')
  })
  assert.equal((await materialize([asset], { cache, git: false })).cdn, 1)
  assert.equal(await readFile(join(cache, asset.sha256), 'utf8'), 'animation')
})

test('never publishes missing, oversized or corrupt CDN bytes to the cache', async t => {
  const { cache } = await fixture(t)
  const asset = row(resource + 'vfx/skill/2.swf', 'expected')
  const fetch = t.mock.method(globalThis, 'fetch')
  for (const [response, error] of [
    [new Response(null, { status: 404 }), /HTTP 404/],
    [new Response('corrupt'), /SHA-256 mismatch/],
    [new Response(new Uint8Array(16 * 1024 * 1024 + 1), { headers: { 'Content-Length': '3' } }), /Oversized/],
  ]) {
    fetch.mock.mockImplementationOnce(async () => response)
    await assert.rejects(materialize([asset], { cache, git: false }), error)
    assert.deepEqual(await readdir(cache), [])
  }
})
