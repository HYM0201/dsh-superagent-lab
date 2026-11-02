/** What the routing report offers a test; the script is plain JavaScript run by node. */
export interface RoutingOptions {
  limit: number
  state: string
  sessions?: string
}
export interface WorkerModel {
  provider?: string
  model?: string
  effort?: string
  missing?: string
}
export function readSessionLog(file: string): string
export function sessionFile(root: string, sessionId: string): string | undefined
export function workerModel(root: string, sessionId: string): WorkerModel
export function options(argv: string[]): RoutingOptions
