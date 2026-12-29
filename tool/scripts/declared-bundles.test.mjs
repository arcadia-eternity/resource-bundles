import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hash } from './bundle-writer.mjs'
import { BUNDLE_MAX_BYTES, parseBundleIndex } from '../src/services/bundleFormat.mjs'
import { buildDeclaredBundles, packageGroups, verifyDeclaredBundles } from './declared-bundles.mjs'

const host = 'https://cdn.test'
const row = name => ({ kind: 'http', source: host + '/' + name, sha256: hash(name) })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'declared-media-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const media = join(root, 'assets')
  const out = join(root, 'site')
  const pkg = join(root, 'pkg')
  await mkdir(pkg)
  await mkdir(media)
  for (const file of ['z.png', 'a.png', 'b.png', 'c.png', 'unused.png', 's.swf'])
    await writeFile(join(media, file), file)
  const write = (path, data) => writeFile(join(pkg, path), JSON.stringify(data))
  await write('package.json', {
    name: 'sample',
    arcadia: { presentation: 'presentation.json' },
    arcadiaSkins: 'skins.json',
  })
  await write('presentation.json', {
    resources: [
      row('z.png'),
      row('a.png'),
      { ...row('a.png'), source: host + '/alias.png' },
      row('missing.mp3'),
      { ...row('file.png'), kind: 'file' },
      { ...row('unpinned.png'), sha256: undefined },
    ],
  })
  await write('skins.json', { resources: [row('b.png'), row('c.png')] })
  const groups = await packageGroups([pkg])
  groups.push({ group: 'other', resources: [row('s.swf')] })
  return { out, pkg, media, groups, origins: new Map([[host, media]]), index: () => readFile(join(out, 'index.json')) }
}

test('both formats select only pinned package and skin media, isolate groups and leave singletons direct', async t => {
  const { out, groups, origins, index } = await fixture(t)
  for (const ranges of [false, true]) {
    const report = await buildDeclaredBundles(out, groups, { origins, ranges })
    assert.deepEqual([report.selected, report.packed, report.archives, report.direct], [5, 4, 2, 1])
    assert.equal(report.directBytes, 5)
    assert.equal(
      report.originalBytes + report.overheadBytes,
      report.indexBytes + report.archiveBytes + report.directBytes,
    )
    const first = await index()
    const { entries, sizes, offsets } = parseBundleIndex(first, 'remote')
    assert.deepEqual(Object.keys(entries), ['z.png', 'a.png', 'b.png', 'c.png'].map(hash))
    assert.notEqual(entries[hash('a.png')], entries[hash('b.png')])
    if (ranges) {
      const archive = await readFile(join(out, entries[hash('a.png')] + '.bin'))
      for (const name of ['z.png', 'a.png']) {
        const start = offsets[hash(name)]
        assert.equal(archive.subarray(start, start + sizes[hash(name)]).toString(), name)
      }
    } else assert.equal(offsets, undefined)
    await buildDeclaredBundles(out, groups, { origins, ranges })
    assert.deepEqual(await index(), first)
    await assert.rejects(verifyDeclaredBundles(out, groups.slice(1)), /Unexpected archive member/)
    await writeFile(join(out, entries[hash('a.png')] + '.bin'), 'bad')
    await assert.rejects(verifyDeclaredBundles(out, groups), /Bad archive/)
  }
})

test('preserves the last index on invalid data and rejects references outside the source root', async t => {
  const { out, pkg, media, groups, origins, index } = await fixture(t)
  await buildDeclaredBundles(out, groups, { origins })
  const previous = await index()
  await writeFile(join(media, 'z.png'), 'edited')
  await assert.rejects(buildDeclaredBundles(out, groups, { origins }), /SHA-256 mismatch/)
  assert.deepEqual(await index(), previous)
  await assert.rejects(buildDeclaredBundles(out, groups), /Missing source mapping/)
  groups.push({ group: 'other', resources: [{ ...row('z.png'), sha256: hash('other') }] })
  await assert.rejects(buildDeclaredBundles(out, groups, { origins }), /Conflicting hashes/)
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'other', arcadiaSkins: '../site/index.json' }))
  await assert.rejects(packageGroups([pkg]), /Outside source root/)
})

test('v2 rejects duplicate identities, unknown instructions and ZIP envelopes exceeding the transport limit', () => {
  const file = [hash('img'), 1000]
  const parse = (members, extra = {}) =>
    parseBundleIndex(
      Buffer.from(JSON.stringify({ formatVersion: 2, archives: { [hash('zip')]: members }, ...extra })),
      'remote',
    )
  for (const members of [
    [],
    [file, file],
    [[file[0], BUNDLE_MAX_BYTES]],
    [[file[0], -1]],
    [[file[0], 1, 3]],
    [['../path', 4]],
  ])
    assert.throws(() => parse(members))
  assert.throws(() => parse([file], { preloadArchives: [] }))
  assert.throws(() => parse([file], { archives: { [hash('a')]: [file], [hash('b')]: [file] } }))
})
