import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { buildDeclaredBundles, verifyDeclaredBundles } from '../tool/scripts/declared-bundles.mjs'
import { materialize } from './materialize.mjs'

const { values } = parseArgs({ options: { verify: { type: 'boolean' }, mirror: { type: 'string' } } })
const groups = JSON.parse(await readFile('.cache/selection.json'))
const rows = groups.flatMap(group => group.resources)
const cache = '.cache/originals'

async function verify(root) {
  const report = await verifyDeclaredBundles(root, groups)
  const { archives, formatVersion } = JSON.parse(await readFile(root + '/index.json'))
  assert.equal(formatVersion, 2)
  assert(report.archives && report.packed, 'Empty official bundle index')
  assert.deepEqual((await readdir(root)).sort(), ['index.json', ...Object.keys(archives).map(id => id + '.bin')].sort())
  return report
}

async function build() {
  console.log('Origins', await materialize(rows, { cache, mirror: values.mirror }))
  await mkdir('.cache', { recursive: true })
  const temp = await mkdtemp('.cache/site-')
  try {
    const report = await buildDeclaredBundles(temp, groups, { cache, ranges: true })
    await verify(temp)
    // Publish from a clean directory, keeping old local output until verification passes.
    await rm('public', { recursive: true, force: true })
    await rename(temp, 'public')
    return report
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

const report = values.verify ? await verify('public') : await build()
console.log(report)
if (!values.verify && process.env.GITHUB_STEP_SUMMARY) {
  const ratio = ((100 * report.overheadBytes) / report.originalBytes).toFixed(2)
  const lines = [
    '## Official image and SWF selection',
    rows.length + ' declared URLs, ' + report.selected + ' unique originals.',
    report.packed + ' entries in ' + report.archives + ' archives, ' + report.direct + ' original URLs kept direct.',
    'Cold full download adds ' + report.overheadBytes + ' bytes (' + ratio + '%) before HTTP compression.',
  ]
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n\n') + '\n')
}
