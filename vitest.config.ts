import { defineConfig } from 'vitest/config'
// Share one React instance across DSH client packages and tests.
//
// `maxWorkers` is capped because a full run starts a worker per CPU core and each one loads the whole Runtime: measured
// on this host at 0.37 GB free of 15.78 GB, that made unrelated files time out in their own setup rather than in their
// assertions (three different files failed across two runs, all with "Test timed out in 5000ms", every one passing when
// run alone). Capping the count keeps every file inside its existing 5000 ms budget instead of raising it, which would
// hide a real slow test. On a host with memory to spare this only means less parallelism, never a changed result.
export default defineConfig({ resolve: { dedupe: ['react', 'react-dom'] },
  test: { include: ['tests/**/*.spec.{ts,tsx}'], maxWorkers: 4 } })
