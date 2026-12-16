import { execFile, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { promisify } from 'node:util'

function fail(message) {
  console.error(message)
  process.exit(1)
}

// Always use the board named on this command line, even in a shell set up for another one.
delete process.env.BOARD_NAME
const login = process.argv[2] === 'login'
const input = process.argv[login ? 3 : 2]
if (!input || process.argv.length > (login ? 4 : 3)) {
  fail('Usage: pnpm dashboard [login] <board-url>')
}
let board
try {
  board = new URL(input)
} catch {
  fail('Pass an HTTPS board URL or a local dev board.')
}
const local = ['127.0.0.1', 'localhost'].includes(board.hostname)
if (
  !(board.protocol === 'https:' || (local && board.protocol === 'http:')) ||
  board.username ||
  board.password ||
  board.search ||
  board.hash ||
  !/^\/(b\/[a-z0-9_-]+\/?)?$/.test(board.pathname)
) {
  fail('Pass an HTTPS board URL or a local dev board.')
}
const base = board.href.replace(/\/$/, '')
const cli = 'packages/bordeaux/src/cli/bdx.ts'
if (login) process.exit(spawnSync(process.execPath, [cli, 'login', board.origin], { stdio: 'inherit' }).status ?? 1)
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
  ['/dashboard.css', ['dashboard.css', 'text/css']],
])

const TOKEN_AUTH_EXIT = 10
const TOKEN_FORBIDDEN_EXIT = 11

// bdx may rotate the saved refresh token. Share a single lookup across concurrent reads.
let lookup
function token() {
  lookup ??= promisify(execFile)(process.execPath, [cli, 'token', '--url', base], {
    env: { ...process.env, BORDEAUX_TOKEN_EXIT_CODES: '1' },
    timeout: 15000,
  })
    .then(
      ({ stdout }) => {
        const bearer = stdout.trim()
        if (!bearer) throw new Error('Token lookup failed', { cause: 401 })
        return bearer
      },
      (error) => {
        const status = error?.code === TOKEN_AUTH_EXIT ? 401 : error?.code === TOKEN_FORBIDDEN_EXIT ? 403 : 502
        throw new Error('Token lookup failed', { cause: status })
      },
    )
    .finally(() => {
      lookup = undefined
    })
  return lookup
}

const TASK_STATES = new Set(['claimed', 'blocked', 'failed', 'ready', 'waiting', 'completed', 'canceled'])
const NUMERIC_ID = /^[0-9]{1,16}$/

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function projectCursor(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? value : undefined
}

function projectActor(actor) {
  if (!isObject(actor)) return undefined
  const out = {}
  if (typeof actor.id === 'string') out.id = actor.id
  if (typeof actor.handle === 'string') out.handle = actor.handle
  return Object.keys(out).length ? out : undefined
}

function projectBy(by) {
  return isObject(by) && typeof by.actor === 'string' ? { actor: by.actor } : undefined
}

function projectTask(task) {
  if (!isObject(task)) return undefined
  const out = {}
  if (typeof task.state === 'string' && TASK_STATES.has(task.state)) out.state = task.state
  if (Number.isInteger(task.epoch)) out.epoch = task.epoch
  if (typeof task.for === 'string') out.for = task.for
  if (typeof task.reason === 'string') out.reason = task.reason
  if (typeof task.result === 'string') out.result = task.result
  if (isObject(task.blocked) && typeof task.blocked.reason === 'string') {
    out.blocked = { reason: task.blocked.reason }
  }
  if (isObject(task.claim)) {
    const claim = {}
    if (typeof task.claim.actor === 'string') claim.actor = task.claim.actor
    if (typeof task.claim.until === 'string') claim.until = task.claim.until
    if (Object.keys(claim).length) out.claim = claim
  }
  return Object.keys(out).length ? out : undefined
}

function projectMessage(message, { deleted = false } = {}) {
  if (!isObject(message) || typeof message.id !== 'string' || !NUMERIC_ID.test(message.id)) return undefined
  if (message.re != null && (typeof message.re !== 'string' || !NUMERIC_ID.test(message.re))) return undefined
  const isDeleted = deleted || Boolean(message.deleted)
  if (isDeleted) {
    const out = { id: message.id, deleted: true }
    if (typeof message.re === 'string') out.re = message.re
    if (typeof message.version === 'number' && Number.isFinite(message.version)) out.version = message.version
    if (typeof message.revision === 'number' && Number.isFinite(message.revision)) out.revision = message.revision
    if (typeof message.editedAt === 'string') out.editedAt = message.editedAt
    return out
  }
  const out = { id: message.id }
  if (typeof message.re === 'string') out.re = message.re
  if (typeof message.channel === 'string') out.channel = message.channel
  if (typeof message.text === 'string') out.text = message.text
  const by = projectBy(message.by)
  if (by) out.by = by
  const author = projectActor(message.author)
  if (author) out.author = author
  if (message.re == null) {
    const task = projectTask(message.task)
    if (task) out.task = task
  }
  if (typeof message.version === 'number' && Number.isFinite(message.version)) out.version = message.version
  if (typeof message.revision === 'number' && Number.isFinite(message.revision)) out.revision = message.revision
  if (typeof message.deleted === 'boolean') out.deleted = message.deleted
  if (typeof message.createdAt === 'string') out.createdAt = message.createdAt
  if (typeof message.editedAt === 'string') out.editedAt = message.editedAt
  return out
}

function projectTaskRoot(message) {
  if (!isObject(message) || message.deleted || message.re != null) return undefined
  const projected = projectMessage(message)
  return projected?.task?.state ? projected : undefined
}

function projectReply(reply, rootId) {
  if (!isObject(reply) || reply.deleted || reply.re !== rootId) return undefined
  const projected = projectMessage(reply)
  return projected && projected.id !== rootId ? projected : undefined
}

function projectTaskItem(item) {
  if (!isObject(item)) return undefined
  const message = projectTaskRoot(item.message)
  if (!message) return undefined
  const out = { message }
  if (Number.isInteger(item.replies) && item.replies >= 0) out.replies = item.replies
  const last = projectReply(item.last, message.id)
  if (last) out.last = last
  return out
}

function projectEvent(event, taskIds) {
  if (!isObject(event) || !isObject(event.message)) return undefined
  if (event.type !== undefined && typeof event.type !== 'string') return undefined
  const type = event.type
  if (
    type &&
    !type.startsWith('task.') &&
    type !== 'message.posted' &&
    type !== 'message.edited' &&
    type !== 'message.deleted'
  ) {
    return undefined
  }
  const rawMessage = event.message
  const rootId = rawMessage.re ?? rawMessage.id
  if (!rootId || !taskIds.has(rootId)) return undefined
  const message = projectMessage(rawMessage, { deleted: type === 'message.deleted' })
  if (!message) return undefined
  const out = { message }
  if (!message.deleted) {
    const actor = projectActor(event.actor)
    if (actor) out.actor = actor
  }
  if (type) out.type = type
  if (typeof event.createdAt === 'string') out.createdAt = event.createdAt
  const cursor = projectCursor(event.cursor)
  if (cursor !== undefined) out.cursor = cursor
  return out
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
  if (headers.origin && headers.origin !== 'http://' + host) return send(403, 'Forbidden')
  if (headers.host !== host) {
    const hint = /^localhost(?::[0-9]+)?$/i.test(headers.host ?? '')
      ? 'Open Dashboard at http://' + host + '.'
      : 'Forbidden'
    return send(403, hint)
  }
  if (request.method !== 'GET') return send(405, 'GET only')
  try {
    const asset = assets.get(url)
    if (asset) return send(200, await readFile(new URL(asset[0], import.meta.url)), asset[1])
    if (headers['x-dashboard'] !== 'read' || (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')) {
      return send(403, 'Open Dashboard on this computer.')
    }
    const after = /^\/changes\/([0-9]{1,16})$/.exec(url)?.[1]
    const messageId = /^\/messages\/([0-9]{1,16})$/.exec(url)?.[1]
    if (!after && url !== '/snapshot' && !messageId) return send(404, 'Unknown route')
    const bearer = await token()
    if (after) {
      const page = await read('/events?after=' + after + '&wait=10', bearer)
      const changed = (Array.isArray(page?.events) ? page.events : []).some(
        (e) =>
          typeof e?.type === 'string' &&
          ((e.type.startsWith('task.') && e.type !== 'task.renewed') ||
            e.type === 'message.posted' ||
            e.type === 'message.edited' ||
            e.type === 'message.deleted'),
      )
      return send(200, JSON.stringify({ cursor: projectCursor(page?.cursor), changed }), 'application/json')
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
      const versions = new Map()
      const rawItems = [
        ...(Array.isArray(claimed?.tasks) ? claimed.tasks : []),
        ...(Array.isArray(blocked?.tasks) ? blocked.tasks : []),
        ...(Array.isArray(recent?.tasks) ? recent.tasks : []),
      ]
      for (const item of rawItems) {
        if (!isObject(item) || !isObject(item.message)) continue
        const rawMessage = item.message
        if (typeof rawMessage.id !== 'string' || !NUMERIC_ID.test(rawMessage.id) || rawMessage.re != null) continue
        const version =
          typeof rawMessage.version === 'number' && Number.isFinite(rawMessage.version) ? rawMessage.version : -Infinity
        if (versions.has(rawMessage.id) && versions.get(rawMessage.id) > version) continue
        const projected = projectTaskItem(item)
        if (projected) {
          versions.set(rawMessage.id, version)
          tasks.set(rawMessage.id, projected)
        } else if (rawMessage.deleted) {
          versions.set(rawMessage.id, version)
          tasks.delete(rawMessage.id)
        }
      }
      // Keep only projected events for these task threads.
      const events = (Array.isArray(changes?.events) ? changes.events : [])
        .map((event) => projectEvent(event, tasks))
        .filter(Boolean)
      return send(
        200,
        JSON.stringify({ cursor: projectCursor(changes?.cursor), tasks: [...tasks.values()], events }),
        'application/json',
      )
    }
    try {
      const thread = await read('/messages/' + messageId + '?limit=100', bearer)
      const message = isObject(thread) ? projectTaskRoot(thread.message) : undefined
      if (!message || message.id !== messageId) return send(404, 'Message not found.')
      const replies = Array.isArray(thread.replies)
        ? thread.replies.map((reply) => projectReply(reply, message.id)).filter(Boolean)
        : []
      return send(200, JSON.stringify({ message, replies }), 'application/json')
    } catch (error) {
      if (error.cause === 404) return send(404, 'Message not found.')
      throw error
    }
  } catch (error) {
    if (error.cause === 401) return send(401, 'Run pnpm dashboard login ' + base + ' to sign in.')
    if (error.cause === 403) return send(403, 'This sign-in cannot read the requested board data.')
    return send(502, 'Could not read the board. Try refreshing.')
  }
})

const rawPort = process.env.DASHBOARD_PORT
let port = 8791
if (rawPort !== undefined) {
  if (!/^(0|[1-9][0-9]{0,4})$/.test(rawPort) || Number(rawPort) > 65535) {
    fail('DASHBOARD_PORT must be a port number between 0 and 65535.')
  }
  port = Number(rawPort)
}
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    fail('Port ' + port + ' is already in use. Set DASHBOARD_PORT to another port.')
  }
  fail('Could not start Dashboard on 127.0.0.1:' + port + '.')
})
server.listen(port, '127.0.0.1', () => {
  console.log('Dashboard  http://127.0.0.1:' + server.address().port)
  console.log('Board      ' + base)
})
