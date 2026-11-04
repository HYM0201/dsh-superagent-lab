/**
 * Verifies that everything the shipped README and documents link to is actually inside the tarball.
 *
 * `pnpm pack` ships only what `files` in package.json lists. A link to a document that is not listed is a dead link
 * for the person who installed the package and cannot read it in a checkout, so the field and the links are checked
 * against each other here rather than discovered after a release.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const manifest = JSON.parse(read('package.json')) as { files: string[]; main: string }
/** npm and pnpm always ship these, whatever `files` says. */
const ALWAYS = ['package.json', 'LICENSE', 'README.md']

/** A repo-relative path, as markdown writes it. */
const files = (directory: string): string[] => readdirSync(join(ROOT, directory), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))

/** Turns a `files` entry into a matcher: `docs/*.md` covers one level, `lib` covers the directory. */
function covers(entry: string, path: string): boolean {
  const pattern = entry.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')
  if (new RegExp(`^${pattern}$`).test(path)) return true
  return !entry.includes('*') && path.startsWith(`${entry}/`)
}

const links = (path: string): string[] =>
  [...read(path).matchAll(/\]\(([^)\s]+)\)/g)]
    .map(match => match[1]!.split('#')[0]!)
    .filter(target => target !== '' && !/^[a-z]+:/.test(target) && !target.startsWith('/'))

const shipped = ['README.md', 'SETUP.md', 'USER_GUIDE.md', ...files('docs').filter(path => path.endsWith('.md'))]

describe('packaging', () => {
  it('ships every file that the shipped documents link to', () => {
    const missing = shipped.flatMap(path => links(path).flatMap(target => {
      const resolved = posix.normalize(posix.join(posix.dirname(path), target))
      if (ALWAYS.includes(resolved) || manifest.files.some(entry => covers(entry, resolved))) return []
      return [`${path} -> ${target}`]
    }))
    expect(missing).toEqual([])
  })

  it('ships the entry point its manifest names', () => {
    expect(manifest.files.some(entry => covers(entry, manifest.main))).toBe(true)
  })

  it('does not ship sources or tests', () => {
    expect(manifest.files.some(entry => covers(entry, 'src/index.ts') || covers(entry, 'tests/docs.spec.ts'))).toBe(false)
  })
})