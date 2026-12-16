const $ = (id) => document.getElementById(id)
const shapes = {
  blocked: '<circle cx="8" cy="8" r="6.3"/><path d="M6.4 6v4m3.2-4v4"/>',
  claimed: '<circle cx="8" cy="8" r="6.3" stroke-dasharray="2 3"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  completed: '<circle cx="8" cy="8" r="6.3"/><path d="m5 8 2 2 4-4"/>',
}
const filterIcons = {
  open: '<circle cx="8" cy="8" r="6.25"/><circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none"/>',
  closed: shapes.completed,
  all: '<path d="M6 3h8M6 8h8M6 13h8M2 3h.5M2 8h.5M2 13h.5"/>',
  ready: '<circle cx="8" cy="8" r="6.25"/>',
  waiting: '<circle cx="8" cy="8" r="6.25"/><path d="M8 4v4l3 2"/>',
  failed: '<circle cx="8" cy="8" r="6.25"/><path d="m6 6 4 4m0-4-4 4"/>',
  canceled: '<circle cx="8" cy="8" r="6.25"/><path d="m4 12 8-8"/>',
}
const icon = (name, size = 15) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${shapes[name] ?? filterIcons[name]}</svg>`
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
const dialog = $('thread')
let tasks
let filter = 'open'
let selected
let minutes = 60
let autoWindow = true
const windowKey = 'bordeaux.window.' + base.pathname
let now = Date.now()
let opener
let threadRequest = 0
const openStates = new Set(['claimed', 'blocked', 'ready', 'waiting'])
function matching(rows, status) {
  if (status === 'all') return rows
  if (status === 'open') return rows.filter((t) => openStates.has(t.state))
  if (status === 'closed') return rows.filter((t) => !openStates.has(t.state))
  return rows.filter((t) => t.state === status)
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
    last,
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
  box.innerHTML = html
  if (restore) $(restore)?.focus({ preventScroll: true })
}

const start = () => now - minutes * 60000
const inWindow = (at) => at >= start() && at <= now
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

const picker = $('windowPicker')
const amount = $('amount')
const unit = $('unit')
const presets = [...picker.querySelectorAll('[data-minutes]')]

function selectWindow(value) {
  autoWindow = false
  minutes = value
  const days = minutes % 1440 === 0 && minutes > 1440
  const hours = minutes % 60 === 0
  const label = days ? minutes / 1440 + ' days' : hours ? minutes / 60 + ' hours' : minutes + ' min'
  $('windowLabel').textContent = minutes === 60 ? 'Last hour' : 'Last ' + label
}

function setWindow(value) {
  selectWindow(value)
  try {
    localStorage.setItem(windowKey, String(minutes))
  } catch {
    // The window still applies when the browser disables storage.
  }
  picker.close()
  refreshView()
}

function validMinutes(value) {
  return Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(now - value * 60000).getTime())
}

try {
  const saved = Number(localStorage.getItem(windowKey))
  if (validMinutes(saved)) selectWindow(saved)
} catch {
  // Use the initial window when storage is unavailable.
}

function validateRange() {
  for (const option of unit.options) {
    option.textContent = option.dataset.unit + (amount.valueAsNumber === 1 ? '' : 's')
  }
  const value = amount.valueAsNumber * Number(unit.value)
  amount.setCustomValidity(amount.valueAsNumber > 0 && !validMinutes(value) ? 'Choose a shorter time window.' : '')
  for (const button of presets) button.setAttribute('aria-pressed', String(Number(button.dataset.minutes) === value))
}

$('windowButton').addEventListener('click', () => {
  const value = minutes
  unit.value = value > 1440 && value % 1440 === 0 ? '1440' : value % 60 === 0 ? '60' : '1'
  amount.value = value / Number(unit.value)
  validateRange()
  picker.showModal()
})
$('windowForm').addEventListener('input', validateRange)
$('windowForm').addEventListener('submit', (event) => {
  event.preventDefault()
  setWindow(amount.valueAsNumber * Number(unit.value))
})
$('cancel').addEventListener('click', () => picker.close())
for (const button of presets) button.addEventListener('click', () => setWindow(Number(button.dataset.minutes)))

const choices = $('statusChoices')
const filterButton = $('statusButton')
const options = ['all', ...openStates, 'completed', 'failed', 'canceled']
const filterLabel = (value) => (value === 'all' ? 'All tasks' : cap(value))

for (const value of options) {
  const button = document.createElement('button')
  button.dataset.filter = value
  choices.append(button)
}
const filters = $('status').querySelectorAll('[data-filter]')
for (const button of filters) {
  const value = button.dataset.filter
  button.innerHTML = `${icon(value, 16)} ${filterLabel(value)} <span class="count"></span>`
}

function updateFilters(current) {
  const counts = { all: current?.length, open: 0, closed: 0 }
  for (const task of current ?? []) {
    counts[task.state] = (counts[task.state] ?? 0) + 1
    counts[openStates.has(task.state) ? 'open' : 'closed']++
  }
  const count = (value) => (current ? (counts[value] ?? 0) : '')
  for (const button of filters) {
    const value = button.dataset.filter
    button.setAttribute('aria-pressed', String(filter === value))
    button.querySelector('.count').textContent = count(value)
  }
  const specific = options.includes(filter)
  $('scopes').hidden = specific
  $('selection').hidden = $('clearStatus').hidden = !specific
  if (specific) {
    update('selection', filterLabel(filter) + ' <span class="count">' + count(filter) + '</span>')
  }
  filterButton.setAttribute(
    'aria-label',
    specific ? 'Filter by status, ' + $('selection').textContent : 'Filter by status',
  )
}

$('status').addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (!button || button === filterButton) return
  filter = button.dataset.filter ?? 'open'
  choices.hidePopover()
  refreshView()
  if (button === $('clearStatus')) $('scopes').querySelector('[aria-pressed=true]').focus()
  else if (choices.contains(button)) filterButton.focus()
})

function positionChoices() {
  const rect = filterButton.getBoundingClientRect()
  choices.style.setProperty('--menu-top', rect.bottom + 6 + 'px')
  const left = rect.right - choices.offsetWidth
  choices.style.left = Math.max(8, Math.min(innerWidth - choices.offsetWidth - 8, left)) + 'px'
}
choices.addEventListener('beforetoggle', (event) => {
  if (event.newState !== 'open') return
  const selected = choices.querySelector('[aria-pressed=true]') ?? choices.querySelector('button')
  for (const button of choices.querySelectorAll('button')) button.autofocus = button === selected
  requestAnimationFrame(() => {
    if (!choices.matches(':popover-open')) return
    positionChoices()
    selected.scrollIntoView({ block: 'nearest' })
  })
})
window.addEventListener('resize', () => {
  if (choices.matches(':popover-open')) positionChoices()
})
choices.addEventListener('focusout', (event) => {
  if (event.relatedTarget && !choices.contains(event.relatedTarget) && event.relatedTarget !== filterButton)
    choices.hidePopover()
})
choices.addEventListener('keydown', (event) => {
  const buttons = [...choices.querySelectorAll('button')]
  const i = buttons.indexOf(document.activeElement)
  const targets = {
    ArrowDown: (i + 1) % buttons.length,
    ArrowUp: (i + buttons.length - 1) % buttons.length,
    Home: 0,
    End: buttons.length - 1,
  }
  if (!Object.hasOwn(targets, event.key)) return
  event.preventDefault()
  buttons[targets[event.key]].focus()
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'f' || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return
  if (document.querySelector('dialog[open]') || event.target.closest('input, textarea, select, [contenteditable]'))
    return
  event.preventDefault()
  filterButton.focus()
  filterButton.click()
})

function scale() {
  const steps = minutes === 10080 ? 7 : 6
  $('tasks').style.setProperty('--step', 100 / steps + '%')
  const ticks = Array.from({ length: steps }, (_, i) => {
    const at = start() + ((now - start()) * i) / steps
    let label = clock(at)
    if (minutes < steps) label += ':' + String(new Date(at).getSeconds()).padStart(2, '0')
    if (minutes > 1440) label = day(at) + (minutes < steps * 1440 ? '<br>' + label : '')
    return `<span style="left:${position(at)}%" title="${stamp(at)}">${label}</span>`
  })
  update('ruler', `<span class="heading">Task &amp; agent</span><div class="axis">${ticks.join('')}<b>Now</b></div>`)
}

function spanTitle({ at, end, type }) {
  const label = cap(type) + ' · ' + stamp(at)
  return end === now ? label + ' – now' : label + ' – ' + stamp(end) + ' · ' + duration(end - at)
}

function track(t, spans) {
  const runs = []
  for (const span of spans) {
    const last = runs.at(-1)
    if (last && last.at(-1).end === span.at) last.push(span)
    else runs.push([span])
  }
  const bars = runs.map((run) => {
    const left = position(run[0].at)
    const width = position(run.at(-1).end) - left
    const phases = run.map((span) => {
      const elapsed = span.end - span.at
      const title = spanTitle(span)
      return `<span class="bar ${span.state}" title="${title}" style="flex:${Math.max(1, elapsed)}">
        <span class="sr">${title}</span>
        <span aria-hidden="true" class="elapsed"><span>${cap(span.type)} · </span>${duration(elapsed)}</span>
      </span>`
    })
    return `<span class="run ${left > 50 ? 'late' : ''}" style="left:min(${left}%,100% - 3px);width:${width}%">${phases.join('')}</span>`
  })
  if (!bars.length && inWindow(t.lastAt)) {
    const title = 'Last event · ' + stamp(t.lastAt)
    bars.push(
      `<span class="point" style="left:clamp(6px,${position(t.lastAt)}%,100% - 6px)" title="${title}"><span class="sr">${title}</span></span>`,
    )
  }
  return `<span class="track">${bars.join('')}</span>`
}

function lane(t, spans) {
  const timing = t.stateAt && inWindow(t.stateAt) ? time(t.stateAt) : ''
  const name = escapeText(t.message.text || 'Task #' + t.id)
  const blocked = t.state === 'blocked' || t.state === 'failed'
  const note = blocked && t.reason ? escapeText(t.reason) : ''
  return `<button id="task-${t.id}" class="lane ${t.state}" data-task="${t.id}" aria-haspopup="dialog">
    <span class="label">${avatar(t.actor)}
      <span class="subject" title="${name}">${name}</span>
      <span class="by"><span>#${t.id}</span><b>${t.showAuthor ? 'Posted by ' : ''}${escapeText(t.actor)}</b>
        ${stateLabel(t.state)}${t.expired ? 'Lease expired' : timing}
      </span>
      ${note ? '<span class="summary">' + note + '</span>' : ''}
    </span>
    ${track(t, spans)}
  </button>`
}

function list() {
  if (!tasks) {
    updateFilters()
    return scale()
  }
  if (autoWindow) {
    const recentClaim = Math.max(
      ...matching(tasks, 'open').flatMap((t) =>
        intervals(t)
          .filter((s) => s.type === 'claimed')
          .map((s) => s.end),
      ),
    )
    const preset = presets.find((b) => recentClaim >= now - Number(b.dataset.minutes) * 60000)
    selectWindow(Number(preset?.dataset.minutes ?? 60))
  }
  // An active claim overlaps the window even if the agent hasn't posted recently.
  const feed = main.dataset.view === 'feed'
  const current = tasks.filter((t) =>
    feed ? t.history.some(activityInWindow) : t.state === 'claimed' || inWindow(t.lastAt),
  )
  updateFilters(current)
  const rows = matching(current, filter)
  if (feed) return activity(rows)
  scale()
  const lanes = rows.map((t) => {
    const spans = intervals(t)
      .filter((s) => s.end > start())
      .map((s) => ({ ...s, at: Math.max(start(), s.at) }))
    return lane(t, spans)
  })
  update('lanes', lanes.join('') || '<p class="empty">No matching tasks in this window.</p>')
}

function activityInWindow(event) {
  return event.type !== 'task.created' && inWindow(Date.parse(event.createdAt))
}

function activity(rows) {
  const events = rows
    .flatMap((t) => t.history.filter(activityInWindow).map((e) => ({ t, e })))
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

const captions = [
  'Decanting the backlog…',
  'Teaching flaky tests to commit…',
  'Rebasing the office plants…',
  'Mediating a merge conflict…',
  'Pairing agents with tickets…',
  'Letting the builds breathe…',
  'Pruning the dependency tree…',
  'Convincing CI it worked locally…',
  'Sorting tickets by drama…',
  'Estimating the estimates…',
]
let captionIndex = Math.floor(Math.random() * captions.length)

async function read(path, signal) {
  const response = await fetch(new URL(path, base), {
    headers: { 'x-factory': 'read' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  })
  if (!response.ok) throw new Error(await response.text(), { cause: response.status })
  return response.json()
}

async function snapshot(signal) {
  const request = read('snapshot', signal)
  if (tasks) return request
  const pour = $('pourTemplate').content.firstElementChild.cloneNode(true)
  const caption = pour.querySelector('#caption')
  function nextCaption() {
    caption.textContent = captions[captionIndex++ % captions.length]
  }
  nextCaption()
  caption.addEventListener('animationiteration', nextCaption)
  $('feed').after(pour)
  try {
    return await request
  } finally {
    pour.remove()
  }
}

function showThread(task, message, replies) {
  const info = task.reason || (task.state === 'claimed' ? 'Claim expires ' + stamp(task.message.task.claim.until) : '')
  const timings = intervals(task)
    .map((span) => '<li>' + spanTitle(span) + '</li>')
    .join('')
  const count =
    (task.replies > 100 ? 'Latest 100 of ' : '') + task.replies + (task.replies === 1 ? ' reply' : ' replies')
  const rows = replies
    .filter((r) => !r.deleted)
    .reverse()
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
     <h3>${count}</h3>${rows[0] ?? ''}<div id="olderReplies"></div></div>`,
  )
  update('olderReplies', rows.slice(1).join(''))
}

let detailController
async function thread(task) {
  const current = ++threadRequest
  detailController?.abort()
  $('threadId').textContent = 'Task #' + task.id
  const box = $('detail')
  const opening = box.dataset.task !== task.id
  if (opening) {
    dialog.classList.toggle('has-history', task.replies > 1)
    box.dataset.task = task.id
    box.scrollTop = 0
  }
  if (task.detail) return showThread(task, task.detail.message, task.detail.replies)

  const latest = task.last && !task.last.deleted && task.last.re === task.id ? [task.last] : []
  const complete = task.replies === latest.length
  if (opening || complete) showThread(task, task.message, latest)
  if (complete) return

  detailController = new AbortController()
  try {
    const { message, replies } = await read('messages/' + task.id, detailController.signal)
    if (current !== threadRequest) return
    if (message.deleted || !message.task) {
      update('detail', 'This task is no longer available.')
      return
    }
    // Each snapshot replaces the task objects and their saved replies.
    task.detail = { message, replies }
    showThread(task, message, replies)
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
  rendered.delete($('detail'))
  $('detail').replaceChildren()
  const trigger = $(opener)
  if (trigger) trigger.focus({ preventScroll: true })
  else document.querySelector('nav [aria-pressed=true]').focus()
})

function refreshView() {
  list()
  $(main.dataset.view).scrollTop = 0
}

document.addEventListener('click', (e) => {
  if (e.target instanceof HTMLDialogElement) {
    const rect = e.target.getBoundingClientRect()
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)
      e.target.close()
  }
  const button = e.target.closest('button')
  if (!button) return
  const { task, view } = button.dataset
  if (button.id === 'close') return dialog.close()
  if (task) {
    selected = task
    opener = button.id
    thread(tasks.find((t) => t.id === task))
    dialog.querySelector('.toolbar').after($('error'))
    dialog.showModal()
    return
  }
  if (view) {
    main.dataset.view = view
    $('tasks').hidden = view !== 'tasks'
    $('feed').hidden = view !== 'feed'
    for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed', String(b === button))
    refreshView()
  }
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
      const data = await snapshot(signal)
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
      main.removeAttribute('aria-busy')
    } catch (error) {
      if (signal.aborted) return
      cursor = undefined
      if ([401, 403].includes(error.cause)) {
        main.removeAttribute('aria-busy')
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
          main.removeAttribute('aria-busy')
          $('error').textContent = 'Board disconnected. Retrying…'
          $('error').hidden = false
        }, 30000)
      }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
  }
}
scale()
document.addEventListener('visibilitychange', monitor)
monitor()
