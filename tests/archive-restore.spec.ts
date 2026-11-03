/**
 * A Ticket that ended can still resume, and an archive sweep may have moved its directory meanwhile.
 *
 * The sweep reads the database once and moves what it finds there. A person's later message on the Ticket's thread
 * resumes it, and without a restore the worker would launch into a directory that no longer holds its files: measured
 * on this host, a resumed Ticket's report vanished twice because the directory had been archived while it was ended.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { restoreArchived } from '../src/executor/dsh.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'restore-archived-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) })

describe('a workspace an archive sweep took', () => {
  it('comes back, with what it held, when its Ticket resumes', async () => {
    const workspace = join(root, 'add-greeting-file-abc123')
    mkdirSync(join(root, '_archive', 'add-greeting-file-abc123'), { recursive: true })
    writeFileSync(join(root, '_archive', 'add-greeting-file-abc123', 'report.md'), 'the work so far')
    expect(existsSync(workspace)).toBe(false)

    await restoreArchived(workspace)

    expect(existsSync(join(workspace, 'report.md'))).toBe(true)
    // The archive keeps nothing behind once the directory is back where its Ticket expects it.
    expect(existsSync(join(root, '_archive', 'add-greeting-file-abc123'))).toBe(false)
  })
  it('leaves a directory that was never archived alone', async () => {
    const workspace = join(root, 'never-archived-abc123')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'notes.md'), 'mine')

    await restoreArchived(workspace)

    expect(existsSync(join(workspace, 'notes.md'))).toBe(true)
  })
  it('does nothing twice, so a second launch of the same Ticket is harmless', async () => {
    const workspace = join(root, 'twice-abc123')
    mkdirSync(join(root, '_archive', 'twice-abc123'), { recursive: true })
    writeFileSync(join(root, '_archive', 'twice-abc123', 'a.txt'), 'a')

    await restoreArchived(workspace)
    await restoreArchived(workspace)

    expect(existsSync(join(workspace, 'a.txt'))).toBe(true)
  })
  it('does nothing for a name the archive does not hold, which is the shared-root case', async () => {
    // A deployment that shares one directory records the root itself for every Ticket; `_archive` sits under the root's
    // parent and holds nothing named after the root, so the check finds nothing and the shared directory is untouched.
    mkdirSync(join(root, 'shared'), { recursive: true })
    writeFileSync(join(root, 'shared', 'ticket-work.txt'), 'shared')

    await restoreArchived(join(root, 'shared'), '9f3e2d1c77aa0011')

    expect(existsSync(join(root, 'shared', 'ticket-work.txt'))).toBe(true)
  })
  it('finds a directory the sweep had to rename because another Ticket had the name', async () => {
    // Two Tickets can produce one directory name. The sweep does not overwrite the first, it stores the second as
    // `<name>-<ticket id, 8>`; a restore that only knew the plain name would leave that work in the archive and start the
    // resumed worker in an empty directory.
    const workspace = join(root, 'add-greeting-abc123')
    mkdirSync(join(root, '_archive', 'add-greeting-abc123-9f3e2d1c'), { recursive: true })
    writeFileSync(join(root, '_archive', 'add-greeting-abc123-9f3e2d1c', 'report.md'), 'the run that was archived second')
    expect(existsSync(workspace)).toBe(false)

    await restoreArchived(workspace, '9f3e2d1c77aa0011')

    expect(existsSync(join(workspace, 'report.md'))).toBe(true)
    expect(existsSync(join(root, '_archive', 'add-greeting-abc123-9f3e2d1c'))).toBe(false)
  })
  it('brings back the work both archived copies hold, keeping the plain name for a file they share', async () => {
    // Two sweeps of one Ticket leave two archived directories. Restoring only the plain one would leave the later run's
    // files in the archive for a Ticket that will never look there again, so both are brought back; a file they both
    // hold keeps the plain copy, which is the one the sweep renamed last.
    const workspace = join(root, 'both-abc123')
    mkdirSync(join(root, '_archive', 'both-abc123'), { recursive: true })
    writeFileSync(join(root, '_archive', 'both-abc123', 'which.txt'), 'plain')
    writeFileSync(join(root, '_archive', 'both-abc123', 'only-plain.txt'), 'plain only')
    mkdirSync(join(root, '_archive', 'both-abc123-9f3e2d1c'), { recursive: true })
    writeFileSync(join(root, '_archive', 'both-abc123-9f3e2d1c', 'which.txt'), 'suffixed')
    writeFileSync(join(root, '_archive', 'both-abc123-9f3e2d1c', 'only-suffixed.txt'), 'suffixed only')

    await restoreArchived(workspace, '9f3e2d1c77aa0011')

    expect(readFileSync(join(workspace, 'which.txt'), 'utf8')).toBe('plain')
    expect(readFileSync(join(workspace, 'only-plain.txt'), 'utf8')).toBe('plain only')
    expect(readFileSync(join(workspace, 'only-suffixed.txt'), 'utf8')).toBe('suffixed only')
    // The file they both held is not deleted: the older copy stays in the archive under its own name.
    expect(readFileSync(join(root, '_archive', 'both-abc123-9f3e2d1c', 'which.txt'), 'utf8')).toBe('suffixed')
  })
  it('removes the suffixed entry from the archive once everything in it is back', async () => {
    const workspace = join(root, 'merged-abc123')
    mkdirSync(join(root, '_archive', 'merged-abc123'), { recursive: true })
    writeFileSync(join(root, '_archive', 'merged-abc123', 'a.txt'), 'a')
    mkdirSync(join(root, '_archive', 'merged-abc123-9f3e2d1c', 'notes'), { recursive: true })
    writeFileSync(join(root, '_archive', 'merged-abc123-9f3e2d1c', 'notes', 'b.txt'), 'b')

    await restoreArchived(workspace, '9f3e2d1c77aa0011')

    expect(readFileSync(join(workspace, 'a.txt'), 'utf8')).toBe('a')
    expect(readFileSync(join(workspace, 'notes', 'b.txt'), 'utf8')).toBe('b')
    expect(existsSync(join(root, '_archive', 'merged-abc123-9f3e2d1c'))).toBe(false)
  })
})