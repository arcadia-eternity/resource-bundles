// This small snapshot also lets publishers build without installing the game.
import { copyFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
const root = process.argv[2]
if (!root) throw Error('Usage: npm run sync-tool -- ../arcadia-eternity')
for (const path of [
  'scripts/bundle-writer.mjs',
  'scripts/declared-bundles.mjs',
  'scripts/declared-bundles.test.mjs',
  'src/services/bundleFormat.mjs',
]) {
  const target = join('tool', path)
  await mkdir(dirname(target), { recursive: true })
  await copyFile(join(root, 'packages/web-ui', path), target)
}
