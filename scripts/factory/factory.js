const $ = (id) => document.getElementById(id)
const shapes = {
  blocked: '<circle cx="8" cy="8" r="6.3"/><path d="M6.4 6v4m3.2-4v4"/>',
  claimed: '<circle cx="8" cy="8" r="6.3" stroke-dasharray="2 3"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  completed: '<circle cx="8" cy="8" r="6.3"/><path d="m5 8 2 2 4-4"/>',
  back: '<path d="M14 8H2m5-5L2 8l5 5"/>',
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
  const color = ['wine', 'jade', 'iris', 'jade', 'iris', 'wine'][i]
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
const mobile = matchMedia('(max-width: 880px)')
let tasks = []
let filter = 'all'
let selected
let hours = 1
let now = Date.now()
let returnView = 'tasks'
let threadRequest = 0
const visible = () => tasks.filter((t) => filter === 'all' || t.state === filter)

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
    reason,
    summary: expired ? 'Lease expired' : reason || last?.text || '',
  }
}

function avatar(actor) {
  return bot(Array.from(actor).reduce((sum, c) => sum + c.charCodeAt(0), 0) % pixel.length)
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
  box.innerHTML = html
  if (focus.id) $(focus.id)?.focus({ preventScroll: true })
}

function list() {
  update(
    'filters',
    ['all', ...states]
      .map((s) => {
        const count = tasks.filter((t) => s === 'all' || t.state === s).length
        if (!count && filter !== s && s !== 'all') return ''
        return `<button id="filter-${s}" data-filter="${s}" aria-pressed="${filter === s}">${cap(s)} <span>${count}</span></button>`
      })
      .join(''),
  )
  update(
    'lanes',
    visible()
      .map(
        (t) => `
    <button id="task-${t.id}" class="lane ${t.state}" data-task="${t.id}" aria-pressed="${selected === t.id}" aria-controls="detail">
      <span class="by">${avatar(t.actor)}<b>${t.showAuthor ? 'Posted by ' : ''}${escapeText(t.actor)}</b><span>#${t.id}</span>${time(t.lastAt)}</span>
      ${stateLabel(t.state)}
      <span class="subject">${escapeText(t.message.text || 'Task #' + t.id)}</span>
      ${t.summary ? `<span class="summary">${escapeText(t.summary)}</span>` : ''}
    </button>`,
      )
      .join('') || '<p class="empty">No tasks match this filter.</p>',
  )
}

function activity() {
  const events = visible()
    .flatMap((t) => t.history.map((e) => ({ t, e })))
    .filter(({ e }) => Date.parse(e.createdAt) >= now - hours * 3600000 && e.type !== 'task.created')
    .sort((a, b) => Date.parse(b.e.createdAt) - Date.parse(a.e.createdAt) || Number(b.e.cursor) - Number(a.e.cursor))
  update(
    'detail',
    events
      .map(({ t, e }) => {
        const post = e.type === 'message.posted'
        const action = post ? (e.message.re ? 'replied to' : 'posted') : e.type.slice(5).replaceAll('_', ' ')
        const actor = e.actor?.handle ?? 'board'
        const body = post ? e.message.text : (e.type === 'task.' + t.state && t.reason) || t.message.text
        const key = escapeText(e.cursor ?? 'post-' + e.message.id)
        return `<button class="event" id="event-${key}" data-task="${t.id}">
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
  $('threadId').textContent = '#' + task.id
  $('back').innerHTML = icon('back') + (mobile.matches && returnView === 'tasks' ? 'Tasks' : 'Activity')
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
  const task = tasks.find((t) => t.id === selected)
  if (!task && selected) {
    selected = undefined
    main.dataset.view = returnView
  }
  for (const button of document.querySelectorAll('nav button'))
    button.setAttribute('aria-pressed', String(button.dataset.view === main.dataset.view))
  list()
  $('feedTools').hidden = !!task
  $('threadTools').hidden = !task
  if (task) thread(task)
  else {
    threadRequest++
    detailController?.abort()
    delete $('detail').dataset.task
    activity()
  }
}

let scrollTop = 0
function show(view, id) {
  if (id) {
    returnView = main.dataset.view === 'feed' ? 'feed' : 'tasks'
    if (!mobile.matches || returnView === 'tasks') scrollTop = $('lanes').scrollTop
  }
  selected = id
  main.dataset.view = view
  render()
  if (view === 'tasks') $('lanes').scrollTop = scrollTop
  $('detail').scrollTop = 0
}

document.addEventListener('click', (e) => {
  const button = e.target.closest('button')
  if (!button) return
  const { filter: next, task, hours: windowHours, view } = button.dataset
  if (next) {
    filter = next
    scrollTop = 0
    show('tasks')
  } else if (windowHours) {
    hours = Number(windowHours)
    for (const b of document.querySelectorAll('[data-hours]')) b.setAttribute('aria-pressed', String(b === button))
    activity()
    $('detail').scrollTop = 0
  } else if (task) {
    if (button.closest('#detail')) main.dataset.view = 'feed'
    show('thread', task)
    $('back').focus({ preventScroll: true })
  } else if (view) show(view)
  else if (button.id === 'back') back()
})

function back() {
  const id = selected
  show(returnView)
  if (!mobile.matches || returnView === 'tasks') $('task-' + id)?.focus({ preventScroll: true })
  else document.querySelector('nav [data-view="feed"]').focus()
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selected) back()
})
mobile.addEventListener('change', () => {
  if (selected) render()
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
          if (!selected) activity()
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
