const $ = (id) => document.getElementById(id)
const shapes = {
  blocked: '<circle cx="8" cy="8" r="6.3"/><path d="M6.4 6v4m3.2-4v4"/>',
  claimed: '<circle cx="8" cy="8" r="6.3" stroke-dasharray="2 3"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  completed: '<circle cx="8" cy="8" r="6.3"/><path d="m5 8 2 2 4-4"/>',
}
const icon = (name, size = 15) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${shapes[name]}</svg>`
const pixel = [
  ['00100100', '00111100', '01111110', '11011011', '11011011', '01111110', '00100100', '01100110'],
  ['00111100', '01111110', '11111111', '10011001', '11111111', '01111110', '01011010', '10000001'],
  ['10000001', '01000010', '11111111', '10111101', '10111101', '11111111', '01000010', '11000011'],
  ['00011000', '00111100', '01111110', '11011011', '11111111', '01100110', '00111100', '01000010'],
  ['01000010', '11111111', '11111111', '10011001', '11111111', '01111110', '11000011', '00111100'],
  ['00010000', '00111000', '01111110', '11111111', '10100101', '11111111', '01111110', '01000010'],
]
function bot(i) {
  const path = pixel[i]
    .map((r, y) => Array.from(r, (v, x) => (v === '1' ? 'M' + x + ' ' + y + 'h1v1h-1z' : '')).join(''))
    .join('')
  const color = ['wine', 'iris', 'iris', 'wine', 'jade', 'jade'][i]
  return `<span class="avatar" style="--bot:var(--${color})"><svg aria-hidden="true" width="20" height="20"
    viewBox="-1 -1 10 10" fill="currentColor"><path d="${path}"/></svg></span>`
}

const states = ['claimed', 'blocked', 'failed', 'ready', 'waiting', 'completed', 'canceled']
const escapeText = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const cap = (s) => s[0].toUpperCase() + s.slice(1)
const clock = (timestamp) =>
  new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
const day = (timestamp) => new Date(timestamp).toLocaleDateString([], { day: 'numeric', month: 'short' })
const stamp = (timestamp) => day(timestamp) + ' ' + clock(timestamp)
const stateLabel = (s) => '<span class="state ' + s + '">' + (shapes[s] ? icon(s, 13) : '') + cap(s) + '</span>'
const main = document.querySelector('main')
const base = new URL('.', document.currentScript.src)
const dialog = document.querySelector('dialog')
let tasks = []
let filter = 'open'
let selected
let hours
let now = Date.now()
let opener
let threadRequest = 0
const openStates = new Set(['claimed', 'blocked', 'ready', 'waiting'])
function matching(status) {
  if (status === 'all') return tasks
  return tasks.filter((t) => (status === 'open' ? openStates.has(t.state) : t.state === status))
}

function age(at) {
  const minutes = Math.floor((now - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + 'm ago'
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h ago'
  return Math.floor(minutes / 1440) + 'd ago'
}

function summarize({ message, last, replies }, events) {
  const { task, id } = message
  if (!/^[0-9]+$/.test(id)) throw new Error('Invalid board task ID.')
  const history = events.filter(
    (e) =>
      (e.message.re ?? e.message.id) === id &&
      (e.type.startsWith('task.') || e.type === 'message.posted') &&
      !e.message.deleted,
  )
  const expired = task.state === 'claimed' && Date.parse(task.claim.until) <= now
  const state = expired ? 'ready' : task.state
  if (!states.includes(state)) throw new Error('Unknown board task state.')
  const end = history.findLast((e) => e.type === 'task.' + state)
  // A task may outlive the event window. Its root and last reply still have reliable timestamps.
  for (const m of [message, last]) {
    if (m && !m.deleted && !history.some((e) => e.type === 'message.posted' && e.message.id === m.id)) {
      history.push({ message: m, actor: m.author, createdAt: m.createdAt, type: 'message.posted' })
    }
  }
  history.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  const worker = state === 'claimed' ? task.claim.actor : null
  const handle =
    worker === message.by.actor ? message.author?.handle : worker === last?.by.actor ? last?.author?.handle : null
  const unclaimed = state === 'ready' || state === 'waiting'
  const changedBy = end?.actor?.handle ?? end?.actor?.id
  const showAuthor = !worker && !unclaimed && !changedBy
  let actor
  if (worker) actor = handle ?? history.findLast((e) => e.actor?.id === worker)?.actor.handle ?? worker
  else if (unclaimed) actor = task.for ? 'For ' + task.for : 'Unclaimed'
  else actor = changedBy ?? message.author?.handle ?? message.by.actor
  const lastAt = Math.max(Date.parse((last ?? message).createdAt), Date.parse(history.at(-1)?.createdAt) || 0)
  const reason = task.blocked?.reason || task.reason || task.result
  return {
    id,
    state,
    actor,
    showAuthor,
    history,
    message,
    replies,
    lastAt,
    stateAt: !unclaimed && end && Date.parse(end.createdAt),
    reason,
    expired:
      expired || (state === 'ready' && history.findLast((e) => e.type.startsWith('task.'))?.type === 'task.expired'),
  }
}

function avatar(actor) {
  return bot(Array.from(actor).reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) >>> 0, 0) % pixel.length)
}

function time(at) {
  return `<time datetime="${new Date(at).toISOString()}" title="${stamp(at)}">${age(at)}</time>`
}

const rendered = new WeakMap()
function update(id, html) {
  const box = $(id)
  if (rendered.get(box) === html) return
  rendered.set(box, html)
  const focus = document.activeElement
  const restore = box.contains(focus) && focus.id
  const expanded = box.querySelector('#older')?.open
  box.innerHTML = html
  if (expanded && $('older')) $('older').open = true
  if (restore) $(restore)?.focus({ preventScroll: true })
}

const start = () => now - hours * 3600000
const position = (at) => (100 * (at - start())) / (now - start())

function duration(ms) {
  const minutes = Math.floor(ms / 60000)
  if (!minutes) return ms < 1000 ? 'under 1s' : Math.floor(ms / 1000) + 's'
  if (minutes < 60) return minutes + 'm ' + Math.floor((ms / 1000) % 60) + 's'
  return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm'
}

// A post, renewal or assignment doesn't establish either end of a claim.
function intervals(t) {
  const result = []
  let open
  function finish(at, state = open?.type) {
    if (open && at >= open.at && open.at <= now) {
      result.push({ ...open, end: Math.min(now, at), state })
    }
    open = undefined
  }
  for (const e of t.history) {
    if (!e.type.startsWith('task.')) continue
    const at = Date.parse(e.createdAt)
    const type = e.type.slice(5)
    if (type === 'claimed' || type === 'blocked') {
      if (type === 'blocked' && open?.type === 'claimed') finish(at)
      open = { at, type }
    } else if (type === 'unblocked' || type === 'canceled') {
      if (open?.type === 'blocked' || type === 'canceled') finish(at)
      open = undefined
    } else if (['released', 'expired', 'failed', 'completed'].includes(type) && open?.type === 'claimed') {
      finish(at, type === 'completed' ? 'completed' : 'claimed')
    }
  }
  if (open && open.type === t.state) finish(now)
  else if (open?.type === 'claimed' && t.expired && t.message.task.claim)
    finish(Date.parse(t.message.task.claim.until), 'claimed')
  return result
}

function selectWindow(value) {
  hours = value
  for (const button of document.querySelectorAll('.range button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.hours) === hours))
  }
}

function scale() {
  const steps = hours === 168 ? 7 : 6
  $('tasks').style.setProperty('--step', 100 / steps + '%')
  const ticks = Array.from({ length: steps }, (_, i) => {
    const at = start() + ((now - start()) * i) / steps
    return `<span style="left:${position(at)}%" title="${stamp(at)}">${hours === 168 ? day(at) : clock(at)}</span>`
  })
  update('ruler', `<span class="heading">Task &amp; agent</span><div class="axis">${ticks.join('')}<b>Now</b></div>`)
}

function spanTitle({ at, end, type }) {
  const label = cap(type) + ' · ' + stamp(at)
  return end === now ? label + ' – now' : label + ' – ' + stamp(end) + ' · ' + duration(end - at)
}

function track(t, spans) {
  const bars = spans.map((span) => {
    const { at, end, type, state } = span
    const title = spanTitle(span)
    const left = Math.max(0, position(at))
    return `<span class="bar ${state} ${left > 50 ? 'late' : ''}" title="${title}"
        style="left:min(${left}%,100% - 3px);width:${position(end) - left}%">
      <span class="sr">${title}</span>
      <span aria-hidden="true" class="elapsed"><span>${cap(type)} · </span>${duration(end - at)}</span>
    </span>`
  })
  if (!bars.length && t.lastAt >= start() && t.lastAt <= now) {
    const title = 'Last event · ' + stamp(t.lastAt)
    bars.push(
      `<span class="point" style="left:clamp(6px,${position(t.lastAt)}%,100% - 6px)" title="${title}"><span class="sr">${title}</span></span>`,
    )
  }
  return `<span class="track">${bars.join('')}</span>`
}

function lane(t, spans) {
  const timing = t.stateAt ? time(t.stateAt) : ''
  const name = escapeText(t.message.text || 'Task #' + t.id)
  const blocked = t.state === 'blocked' || t.state === 'failed'
  const note = blocked && t.reason ? escapeText(t.reason) : ''
  return `<button id="task-${t.id}" class="lane ${t.state}" data-task="${t.id}" aria-haspopup="dialog">
    <span class="label">${avatar(t.actor)}
      <span class="subject" title="${name}">${name}</span>
      <span class="by"><span>#${t.id}</span><b>${t.showAuthor ? 'Posted by ' : ''}${escapeText(t.actor)}</b>
        ${stateLabel(t.state)}${t.expired ? 'Lease expired' : timing}
      </span>
      ${spans && note ? '<span class="summary">' + note + '</span>' : ''}
    </span>
    ${spans ? track(t, spans) : '<span class="context">' + (note || escapeText(t.reason || '') || time(t.lastAt)) + '</span>'}
  </button>`
}

function list() {
  update(
    'filters',
    ['open', ...states, 'all']
      .map((s) => {
        const count = matching(s).length
        if (!count && filter !== s && s !== 'open' && s !== 'all') return ''
        return `<button id="filter-${s}" data-filter="${s}" aria-pressed="${filter === s}">${cap(s)} <span>${count}</span></button>`
      })
      .join(''),
  )
  const rows = matching(filter)
  if (!hours) {
    const recentClaim = Math.max(
      ...rows.flatMap((t) =>
        intervals(t)
          .filter((s) => s.type === 'claimed')
          .map((s) => s.end),
      ),
    )
    selectWindow([1, 6, 24, 168].find((h) => recentClaim >= now - h * 3600000) ?? 1)
  }
  if (main.dataset.view === 'feed') {
    activity(rows)
    return
  }
  scale()
  const recent = []
  const blockers = []
  const older = []
  for (const t of rows) {
    const spans = intervals(t).filter((s) => s.end > start())
    if (t.lastAt >= start() || t.state === 'claimed' || spans.some((s) => s.type === 'claimed' || s.at >= start())) {
      recent.push(lane(t, spans))
    } else if (t.state === 'blocked' || t.state === 'failed') blockers.push(lane(t))
    else older.push(lane(t))
  }
  update(
    'lanes',
    (filter === 'open' && !rows.length
      ? '<p class="empty">No open tasks. Select All to see past work.</p>'
      : recent.join('') || '<p class="empty">No recent tasks in this window.</p>') +
      (blockers.length ? `<h3>Needs attention · ${blockers.length}</h3>${blockers.join('')}` : '') +
      (older.length
        ? `<details id="older"><summary id="older-toggle">Outside this window · ${older.length}</summary>${older.join('')}</details>`
        : ''),
  )
}

function activity(rows) {
  const events = rows
    .flatMap((t) => t.history.map((e) => ({ t, e })))
    .filter(({ e }) => Date.parse(e.createdAt) >= now - hours * 3600000 && e.type !== 'task.created')
    .sort((a, b) => Date.parse(b.e.createdAt) - Date.parse(a.e.createdAt) || Number(b.e.cursor) - Number(a.e.cursor))
  update(
    'feed',
    events
      .map(({ t, e }) => {
        const post = e.type === 'message.posted'
        const action = post ? (e.message.re ? 'replied to' : 'posted') : e.type.slice(5).replaceAll('_', ' ')
        const actor = e.actor?.handle ?? 'board'
        const body = post ? e.message.text : (e.type === 'task.' + t.state && t.reason) || t.message.text
        const key = escapeText(e.cursor ?? 'post-' + e.message.id)
        return `<button class="event" aria-haspopup="dialog" id="event-${key}" data-task="${t.id}">
     <span class="by">${avatar(actor)}<b>${escapeText(actor)}</b>${time(Date.parse(e.createdAt))}</span>
     <span class="action">${escapeText(action)} #${t.id}</span>
     <span class="excerpt">${escapeText(body)}</span>
   </button>`
      })
      .join('') || '<p class="empty">No activity in this window.</p>',
  )
}

async function read(path, signal) {
  const response = await fetch(new URL(path, base), {
    headers: { 'x-factory': 'read' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  })
  if (!response.ok) throw new Error(await response.text(), { cause: response.status })
  return response.json()
}

let detailController
async function thread(task) {
  const current = ++threadRequest
  detailController?.abort()
  detailController = new AbortController()
  $('threadId').textContent = 'Task #' + task.id
  const box = $('detail')
  if (box.dataset.task !== task.id) {
    box.dataset.task = task.id
    rendered.delete(box)
    box.textContent = 'Loading thread…'
    box.scrollTop = 0
  }
  try {
    const { message, replies } = await read('messages/' + task.id, detailController.signal)
    if (current !== threadRequest) return
    if (message.deleted || !message.task) {
      update('detail', 'This task is no longer available.')
      return
    }
    const info =
      task.reason || (task.state === 'claimed' ? 'Claim expires ' + stamp(task.message.task.claim.until) : '')
    const timings = intervals(task)
      .map((span) => '<li>' + spanTitle(span) + '</li>')
      .join('')
    const count =
      (task.replies > 100 ? 'Latest 100 of ' : '') + task.replies + (task.replies === 1 ? ' reply' : ' replies')
    const rows = replies
      .reverse()
      .filter((r) => !r.deleted)
      .map((r) => {
        const author = r.author?.handle ?? r.by.actor
        return `<article><div class="by">${avatar(author)}<b>${escapeText(author)}</b>${time(Date.parse(r.createdAt))}</div><p>${escapeText(r.text)}</p></article>`
      })
    update(
      'detail',
      `<div class="thread ${task.state}">
     ${stateLabel(task.state)}
     <h2>${escapeText(message.text || 'Task #' + task.id)}</h2>
     <p class="meta">${escapeText(message.channel)} · Posted by ${escapeText(message.author?.handle ?? message.by.actor)} · ${stamp(message.createdAt)}</p>
     ${task.state === 'claimed' ? `<p>Claimed by ${escapeText(task.actor)}</p>` : ''}
     ${info ? `<p class="reason">${escapeText(info)}</p>` : ''}
     ${timings ? '<ul class="timings">' + timings + '</ul>' : ''}
     <h3>${count}</h3>${rows.join('')}</div>`,
    )
  } catch (error) {
    if (current !== threadRequest) return
    if ([401, 403, 404].includes(error.cause)) {
      update('detail', 'This thread is unavailable.')
      return
    }
    setTimeout(() => {
      if (current === threadRequest && !document.hidden) thread(task)
    }, 4000)
  }
}

function render() {
  list()
  if (!selected) return
  const task = tasks.find((t) => t.id === selected)
  if (task) thread(task)
  else dialog.close()
}

dialog.addEventListener('close', () => {
  main.querySelector('header').after($('error'))
  selected = undefined
  threadRequest++
  detailController?.abort()
  delete $('detail').dataset.task
  $('detail').replaceChildren()
  const trigger = $(opener)
  if (trigger) trigger.focus({ preventScroll: true })
  else document.querySelector('nav [aria-pressed=true]').focus()
})

document.addEventListener('click', (e) => {
  if (e.target === dialog) {
    const rect = dialog.getBoundingClientRect()
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
      dialog.close()
  }
  const button = e.target.closest('button')
  if (!button) return
  const { filter: next, task, hours: windowHours, view } = button.dataset
  if (button.id === 'close') return dialog.close()
  if (task) {
    selected = task
    opener = button.id
    thread(tasks.find((t) => t.id === task))
    dialog.querySelector('.toolbar').after($('error'))
    dialog.showModal()
    return
  }
  if (next) filter = next
  if (windowHours) selectWindow(Number(windowHours))
  if (view) {
    main.dataset.view = view
    $('tasks').hidden = view !== 'tasks'
    $('feed').hidden = view !== 'feed'
    for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed', String(b === button))
  }
  list()
  $(main.dataset.view).scrollTop = 0
})

let controller, warning
function monitor() {
  controller?.abort()
  clearTimeout(warning)
  if (document.hidden) return
  controller = new AbortController()
  follow(controller.signal)
}

async function follow(signal) {
  let cursor
  let disconnected = false
  while (!signal.aborted) {
    try {
      if (cursor) {
        const page = await read('changes/' + cursor, signal)
        if (signal.aborted) return
        cursor = page.cursor
        now = Date.now()
        const lapsed = tasks.some((t) => t.state === 'claimed' && Date.parse(t.message.task.claim.until) <= now)
        if (!page.changed && !lapsed) {
          for (const el of document.querySelectorAll('time')) el.textContent = age(Date.parse(el.dateTime))
          list()
          continue
        }
      }
      const data = await read('snapshot', signal)
      if (signal.aborted) return
      now = Date.now()
      tasks = data.tasks
        .filter((t) => t.message.task && !t.message.deleted)
        .map((t) => summarize(t, data.events))
        .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.lastAt - a.lastAt)
      if (!data.cursor) throw new Error('No board cursor')
      cursor = data.cursor
      clearTimeout(warning)
      disconnected = false
      $('error').hidden = true
      render()
    } catch (error) {
      if (signal.aborted) return
      cursor = undefined
      if ([401, 403].includes(error.cause)) {
        tasks = []
        update('lanes', '')
        update('feed', '')
        render()
        clearTimeout(warning)
        $('error').textContent = error.message
        $('error').hidden = false
      } else if (!disconnected) {
        disconnected = true
        warning = setTimeout(() => {
          $('error').textContent = 'Board disconnected. Retrying…'
          $('error').hidden = false
        }, 30000)
      }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
  }
}
document.addEventListener('visibilitychange', monitor)
monitor()
