import { execFile, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { promisify } from 'node:util'

// Always use the board named on this command line, even in a shell set up for another one.
delete process.env.BOARD_NAME
const login = process.argv[2] === 'login'
const board = new URL(process.argv[login ? 3 : 2] ?? 'https://dosu-ai.board.dosu.ai')
const local = ['127.0.0.1', 'localhost'].includes(board.hostname)
if (
  !(board.protocol === 'https:' || (local && board.protocol === 'http:')) ||
  board.username ||
  board.password ||
  board.search ||
  board.hash ||
  !/^\/(b\/[a-z0-9_-]+\/?)?$/.test(board.pathname)
) {
  throw new Error('Pass an HTTPS board URL or a local dev board.')
}
const base = board.href.replace(/\/$/, '')
const cli = 'packages/bordeaux/src/cli/bdx.ts'
if (login) process.exit(spawnSync(process.execPath, [cli, 'login', board.origin], { stdio: 'inherit' }).status ?? 1)
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/factory.js', ['factory.js', 'text/javascript']],
  ['/factory.css', ['factory.css', 'text/css']],
])

// bdx may rotate the saved refresh token. Share a single lookup across concurrent reads.
let lookup
function token() {
  lookup ??= promisify(execFile)(process.execPath, [cli, 'token', '--url', base], { timeout: 15000 })
    .then(({ stdout }) => stdout.trim())
    .finally(() => {
      lookup = undefined
    })
  return lookup
}

async function read(path, bearer) {
  const response = await fetch(base + path, {
    headers: { authorization: 'Bearer ' + bearer },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error('Board read failed', { cause: response.status })
  return response.json()
}

const server = createServer(async (request, response) => {
  function send(status, body, type = 'text/plain') {
    response.writeHead(status, {
      'content-type': type + '; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    })
    response.end(body)
  }

  const { url, headers } = request
  const host = '127.0.0.1:' + server.address().port
  if (headers.host !== host || (headers.origin && headers.origin !== 'http://' + host)) return send(403, 'Forbidden')
  if (request.method !== 'GET') return send(405, 'GET only')
  try {
    const asset = assets.get(url)
    if (asset) return send(200, await readFile(new URL(asset[0], import.meta.url)), asset[1])
    if (headers['x-factory'] !== 'read' || (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')) {
      return send(403, 'Open Factory on this computer.')
    }
    const after = /^\/changes\/([0-9]{1,16})$/.exec(url)?.[1]
    if (!after && url !== '/snapshot' && !/^\/messages\/[0-9]+$/.test(url)) return send(404, 'Unknown route')
    const bearer = await token().catch(() => null)
    if (!bearer) return send(401, 'Run pnpm factory login ' + base + ' to sign in.')
    if (after) {
      const page = await read('/events?after=' + after + '&wait=10&all=true', bearer)
      const changed = page.events.some((e) => e.type.startsWith('task.') || e.type.startsWith('message.'))
      return send(200, JSON.stringify({ cursor: page.cursor, changed }), 'application/json')
    }
    if (url === '/snapshot') {
      // Capture the cursor first so a write during the task reads wakes the next wait.
      const changes = await read('/events?last=100', bearer)
      const [claimed, blocked, recent] = await Promise.all([
        read('/tasks?state=claimed&limit=100', bearer),
        read('/tasks?state=blocked&limit=100', bearer),
        read('/tasks?state=all&latest=true&limit=50', bearer),
      ])
      const tasks = new Map()
      for (const item of [...claimed.tasks, ...blocked.tasks, ...recent.tasks]) {
        const { message } = item
        if ((tasks.get(message.id)?.message.version ?? -1) <= message.version) tasks.set(message.id, item)
      }
      // Keep only the events for these threads. The preview never needs raw event payloads.
      const events = changes.events
        .filter((e) => e.message && tasks.has(e.message.re ?? e.message.id))
        .map(({ message, actor, type, createdAt, cursor }) => ({
          message,
          actor,
          type,
          createdAt,
          cursor,
        }))
      return send(
        200,
        JSON.stringify({ cursor: changes.cursor, tasks: [...tasks.values()], events }),
        'application/json',
      )
    }
    const { message, replies } = await read(url + '?limit=100', bearer)
    return send(200, JSON.stringify({ message, replies }), 'application/json')
  } catch (error) {
    if (error.cause === 401) return send(401, 'Run pnpm factory login ' + base + ' to sign in.')
    if (error.cause === 403) return send(403, 'This sign-in cannot read the requested board data.')
    return send(502, 'Could not read the board. Try refreshing.')
  }
})

server.listen(Number(process.env.FACTORY_PORT ?? 8791), '127.0.0.1', () => {
  console.log('Factory  http://127.0.0.1:' + server.address().port)
  console.log('Board    ' + base)
})
