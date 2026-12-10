// A local board under `cf dev`, for conformance, the load test, and the verify-bordeaux skill.
// `cf dev` starts Wrangler's dev server, which starts workerd; each board runs in its own process
// group so stopping it ends all three.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })

/**
 * Starts `cf dev` (`--mode hosted` for hosted mode) on `port`, keeping its state in `state`.
 * `vars` are Wrangler `--var`s; `args` more Wrangler flags. Returns the process and `stop()`.
 */
export function startDev({ port, state, mode, vars = {}, args = [], stdio = ['ignore', 'ignore', 'inherit'] }) {
  const passed = Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`])
  // What follows `--` goes to Wrangler's dev server: `cf dev` takes none of these itself.
  const dev = spawn(join(root, 'node_modules/.bin/cf'), ['dev', ...(mode ? ['--mode', mode] : []), '--', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', state, ...args, ...passed], {
    cwd: root,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CF_SEND_TELEMETRY: 'false' },
    stdio,
    detached: true,
  })
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    stopGroup(dev.pid)
  }
  return { dev, stop }
}

/** Ends a board's process group; a group that's already gone is fine. */
export function stopGroup(pid, signal = 'SIGTERM') {
  try {
    process.kill(-pid, signal)
  } catch {}
}
