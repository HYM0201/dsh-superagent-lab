/** What the archive sweep offers a test; the script itself is plain JavaScript run by node. */
export interface ArchiveDestination {
  problem?: string
  source?: string
  target?: string
  alternate?: string
}
export interface ArchiveOptions {
  dryRun: boolean
  days: number
  root: string
  database?: string
  help?: boolean
}
export interface EndedTicket {
  id: string
  endedAt: number
  directory?: string
}
export function parseArgs(argv: string[]): ArchiveOptions
export function endedTickets(cutoff: number, database: string): EndedTicket[]
export function within(parent: string, child: string): boolean
export function directoryState(path: string): 'directory' | 'file' | 'missing'
export function destination(root: string, directory: unknown, id: string): ArchiveDestination
export function run(options: ArchiveOptions): void
