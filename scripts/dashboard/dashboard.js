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
let initialLoading = true
let pourEl
let snapshotEvents = []
let snapshotCursor
const claimStarts = new Map()
const threadCache = new Map()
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

function isValidDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isValidReply(m) {
  return Boolean(
    m &&
      typeof m === 'object' &&
      !m.deleted &&
      typeof m.id === 'string' &&
      m.by &&
      typeof m.by.actor === 'string' &&
      isValidDate(m.createdAt),
  )
}

function validEvents(list) {
  if (!Array.isArray(list)) return []
  return list.filter(
    (e) =>
      e &&
      typeof e === 'object' &&
      typeof e.type === 'string' &&
      e.message &&
      typeof e.message === 'object' &&
      isValidDate(e.createdAt),
  )
}

// A post, renewal or assignment doesn't establish either end of a claim.
function scanIntervals(history, state, epoch, claim, expired) {
  const result = []
  let open
  function finish(at) {
    if (open && at >= open.at && open.at <= now) {
      result.push({ at: open.at, type: open.type, end: Math.min(now, at) })
    }
    open = undefined
  }
  for (const e of history) {
    if (!e.type.startsWith('task.')) continue
    const at = Date.parse(e.createdAt)
    const type = e.type.slice(5)
    if (type === 'claimed' || type === 'blocked') {
      if (type === 'blocked' && open?.type === 'claimed') finish(at)
      open = { at, type, epoch: e.message?.task?.epoch }
    } else if (type === 'unblocked' || type === 'canceled') {
      if (open?.type === 'blocked' || type === 'canceled') finish(at)
      open = undefined
    } else if (['released', 'expired', 'failed', 'completed'].includes(type) && open?.type === 'claimed') {
      finish(at)
    }
  }
  let liveClaimStart
  if (open && open.type === state) {
    const sameEpoch = state !== 'claimed' || open.epoch == null || epoch == null || open.epoch === epoch
    if (sameEpoch) {
      if (state === 'claimed') liveClaimStart = open.at
      finish(now)
    }
  } else if (open?.type === 'claimed' && expired && claim) {
    finish(Date.parse(claim.until))
  }
  return { result, liveClaimStart }
}

function summarize(item, events, activeClaims) {
  if (!item || typeof item !== 'object') return null
  const { message } = item
  if (!message || typeof message !== 'object' || message.deleted) return null
  const { task, id } = message
  if (!task || typeof task !== 'object') return null
  if (typeof id !== 'string' || !/^[0-9]+$/.test(id)) return null
  if (typeof task.state !== 'string' || !states.includes(task.state)) return null
  if (!message.by || typeof message.by.actor !== 'string' || !isValidDate(message.createdAt)) return null
  if (task.state === 'claimed') {
    if (
      !task.claim ||
      typeof task.claim !== 'object' ||
      typeof task.claim.actor !== 'string' ||
      !task.claim.actor ||
      !isValidDate(task.claim.until)
    ) {
      return null
    }
  }
  const last = isValidReply(item.last) ? item.last : undefined
  const replies = Number.isInteger(item.replies) && item.replies >= 0 ? item.replies : 0
  const history = events.filter(
    (e) =>
      (e.message.re ?? e.message.id) === id &&
      (e.type.startsWith('task.') || e.type === 'message.posted') &&
      !e.message.deleted,
  )
  const expired = task.state === 'claimed' && Date.parse(task.claim.until) <= now
  const state = expired ? 'ready' : task.state
  const end = history.findLast((e) => e.type === 'task.' + state)
  // A task may outlive the event window. Its root and last reply still have reliable timestamps.
  for (const m of [message, last]) {
    if (m && !m.deleted && !history.some((e) => e.type === 'message.posted' && e.message.id === m.id)) {
      history.push({ message: m, actor: m.author, createdAt: m.createdAt, type: 'message.posted' })
    }
  }
  history.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

  let claimStart
  if (state === 'claimed') {
    const { liveClaimStart } = scanIntervals(history, state, task.epoch, task.claim, expired)
    const hasEpoch = Number.isInteger(task.epoch)
    if (liveClaimStart != null) {
      claimStart = liveClaimStart
      if (activeClaims && hasEpoch) {
        claimStarts.set(id, { epoch: task.epoch, actor: task.claim.actor, at: liveClaimStart })
        activeClaims.add(id)
      }
    } else if (hasEpoch) {
      const saved = claimStarts.get(id)
      if (saved && saved.epoch === task.epoch && saved.actor === task.claim.actor) {
        claimStart = saved.at
        activeClaims?.add(id)
      } else if (activeClaims) {
        claimStarts.delete(id)
      }
    }
  }

  const worker = state === 'claimed' ? task.claim.actor : null
  const handle =
    worker === message.by.actor ? message.author?.handle : worker === last?.by.actor ? last?.author?.handle : null
  const unclaimed = state === 'ready' || state === 'waiting'
  const changedBy = end?.actor?.handle ?? end?.actor?.id
  const showAuthor = !worker && !unclaimed && !changedBy
  let actor
  if (worker) actor = handle ?? history.findLast((e) => e.actor?.id === worker)?.actor?.handle ?? worker
  else if (unclaimed) actor = task.for ? 'For ' + task.for : 'Unclaimed'
  else actor = changedBy ?? message.author?.handle ?? message.by.actor
  const lastAt = Math.max(Date.parse((last ?? message).createdAt), Date.parse(history.at(-1)?.createdAt) || 0)
  const reason = task.blocked?.reason || task.reason || task.result
  const stateAt = !unclaimed
    ? end
      ? Date.parse(end.createdAt)
      : state === 'claimed'
        ? claimStart
        : undefined
    : undefined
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
    stateAt,
    claimStart,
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
  if (!box || rendered.get(box) === html) return
  rendered.set(box, html)
  const focus = document.activeElement
  const restore = box.contains(focus) && focus.id
  box.innerHTML = html
  if (restore) $(restore)?.focus({ preventScroll: true })
}

function reconcileChildren(container, nodes) {
  const focus = document.activeElement
  const keepFocus = container.contains(focus) ? focus : null
  const keep = new Set(nodes)
  for (const child of [...container.children]) {
    if (!keep.has(child)) child.remove()
  }
  let cursor = container.firstElementChild
  for (const node of nodes) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling
    } else {
      container.insertBefore(node, cursor)
    }
  }
  if (keepFocus && keepFocus.isConnected && document.activeElement !== keepFocus) {
    keepFocus.focus({ preventScroll: true })
  }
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

function intervals(t) {
  const { result, liveClaimStart } = scanIntervals(
    t.history,
    t.state,
    t.message.task.epoch,
    t.message.task.claim,
    t.expired,
  )
  if (t.state === 'claimed' && liveClaimStart == null && t.claimStart != null && t.claimStart <= now) {
    result.push({ at: t.claimStart, type: 'claimed', end: now })
  }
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
  if (event.defaultPrevented || event.key.toLowerCase() !== 'f') return
  if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return
  if (document.querySelector('dialog[open]')) return
  const target = event.target
  if (
    target instanceof Element &&
    (target.isContentEditable || target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'))
  ) {
    return
  }
  event.preventDefault()
  filterButton.focus()
  filterButton.click()
})

function scale() {
  const steps = minutes === 10080 ? 7 : 6
  $('tasks').style.setProperty('--step', 100 / steps + '%')
  const ruler = $('ruler')
  let axis = ruler.querySelector('.axis')
  if (!axis) {
    ruler.innerHTML = '<span class="heading">Task &amp; agent</span><div class="axis"><b>Now</b></div>'
    axis = ruler.querySelector('.axis')
  }
  const nowLabel = axis.querySelector('b')
  const existing = [...axis.querySelectorAll('span')]
  while (existing.length > steps) existing.pop().remove()
  while (existing.length < steps) {
    const span = document.createElement('span')
    axis.insertBefore(span, nowLabel)
    existing.push(span)
  }
  for (let i = 0; i < steps; i++) {
    const at = start() + ((now - start()) * i) / steps
    let label = clock(at)
    if (minutes < steps) label += ':' + String(new Date(at).getSeconds()).padStart(2, '0')
    if (minutes > 1440) label = day(at) + (minutes < steps * 1440 ? '<br>' + label : '')
    const span = existing[i]
    const left = position(at) + '%'
    if (span.style.left !== left) span.style.left = left
    const title = stamp(at)
    if (span.title !== title) span.title = title
    if (span.innerHTML !== label) span.innerHTML = label
  }
}

function spanTitle({ at, end, type }) {
  const label = cap(type) + ' · ' + stamp(at)
  return end === now ? label + ' – now' : label + ' – ' + stamp(end) + ' · ' + duration(end - at)
}

function trackDescriptor(t, spans) {
  if (t.state === 'claimed' && !spans.some((s) => s.type === 'claimed' && s.end === now)) {
    const text = 'Start unknown'
    return {
      kind: 'bar',
      at: '100%',
      span: '0%',
      textWidth: text.length + 'ch',
      title: 'Claimed · Start unknown',
      text,
    }
  }
  if (!spans.length) {
    if (!inWindow(t.lastAt)) return { kind: 'empty' }
    return {
      kind: 'point',
      left: `clamp(6px,${position(t.lastAt)}%,100% - 6px)`,
      title: 'Last event · ' + stamp(t.lastAt),
    }
  }

  const at = spans[0].at
  const end = spans.at(-1).end
  const elapsed = duration(end - at)
  const left = position(at)
  const width = position(end) - left
  const title = 'Elapsed · ' + stamp(at) + ' – ' + (end === now ? 'now' : stamp(end)) + ' · ' + elapsed
  return {
    kind: 'bar',
    at: left + '%',
    span: width + '%',
    textWidth: elapsed.length + 'ch',
    title,
    text: elapsed,
  }
}

function syncTrack(trackEl, desc) {
  if (trackEl.dataset.kind !== desc.kind) {
    trackEl.dataset.kind = desc.kind
    trackEl.removeAttribute('style')
    trackEl.removeAttribute('title')
    if (desc.kind === 'bar') {
      trackEl.innerHTML = '<span class="sr"></span><span class="bar" aria-hidden="true"></span>'
    } else if (desc.kind === 'point') {
      trackEl.innerHTML = '<span class="point"><span class="sr"></span></span>'
    } else {
      trackEl.replaceChildren()
    }
  }
  if (desc.kind === 'bar') {
    if (trackEl.style.getPropertyValue('--at') !== desc.at) trackEl.style.setProperty('--at', desc.at)
    if (trackEl.style.getPropertyValue('--span') !== desc.span) trackEl.style.setProperty('--span', desc.span)
    if (trackEl.style.getPropertyValue('--text') !== desc.textWidth)
      trackEl.style.setProperty('--text', desc.textWidth)
    if (trackEl.title !== desc.title) trackEl.title = desc.title
    const sr = trackEl.firstElementChild
    const bar = trackEl.lastElementChild
    if (sr.textContent !== desc.title) sr.textContent = desc.title
    if (bar.textContent !== desc.text) bar.textContent = desc.text
  } else if (desc.kind === 'point') {
    const point = trackEl.firstElementChild
    const sr = point.firstElementChild
    if (point.style.left !== desc.left) point.style.left = desc.left
    if (point.title !== desc.title) point.title = desc.title
    if (sr.textContent !== desc.title) sr.textContent = desc.title
  }
}

function syncLane(el, t, spans) {
  const cls = 'lane ' + t.state
  if (el.className !== cls) el.className = cls
  const name = t.message.text || 'Task #' + t.id
  const blocked = t.state === 'blocked' || t.state === 'failed'
  const note = blocked && t.reason ? t.reason : ''
  const labelKey = [t.actor, t.showAuthor ? '1' : '0', name, t.state, t.expired ? '1' : '0', note].join('\0')
  const label = el.firstElementChild
  if (label.dataset.key !== labelKey) {
    label.dataset.key = labelKey
    const escapedName = escapeText(name)
    label.innerHTML = `${avatar(t.actor)}
      <span class="subject" title="${escapedName}">${escapedName}</span>
      <span class="by"><span>#${t.id}</span><b>${t.showAuthor ? 'Posted by ' : ''}${escapeText(t.actor)}</b>
        ${stateLabel(t.state)}${t.expired ? 'Lease expired' : ''}
      </span>
      ${note ? '<span class="summary">' + escapeText(note) + '</span>' : ''}`
  }
  const by = label.querySelector('.by')
  const showTiming = !t.expired && Boolean(t.stateAt && inWindow(t.stateAt))
  let timeEl = by.querySelector('time')
  if (showTiming) {
    if (!timeEl) {
      timeEl = document.createElement('time')
      by.append(timeEl)
    }
    const iso = new Date(t.stateAt).toISOString()
    const title = stamp(t.stateAt)
    const text = age(t.stateAt)
    if (timeEl.dateTime !== iso) timeEl.dateTime = iso
    if (timeEl.title !== title) timeEl.title = title
    if (timeEl.textContent !== text) timeEl.textContent = text
  } else if (timeEl) {
    timeEl.remove()
  }
  syncTrack(el.lastElementChild, trackDescriptor(t, spans))
}

function renderLanes(rows) {
  const box = $('lanes')
  if (!rows.length) {
    if (box.children.length !== 1 || !box.firstElementChild.classList.contains('empty')) {
      box.innerHTML = '<p class="empty">No matching tasks in this window.</p>'
    }
    return
  }
  const existing = new Map()
  for (const child of box.children) {
    if (child.classList.contains('lane')) existing.set(child.dataset.task, child)
  }
  const nodes = rows.map((t) => {
    const spans = intervals(t)
      .filter((s) => s.end > start())
      .map((s) => ({ ...s, at: Math.max(start(), s.at) }))
    let el = existing.get(t.id)
    if (!el) {
      el = document.createElement('button')
      el.id = 'task-' + t.id
      el.dataset.task = t.id
      el.setAttribute('aria-haspopup', 'dialog')
      el.innerHTML = '<span class="label"></span><span class="track"></span>'
    }
    syncLane(el, t, spans)
    return el
  })
  reconcileChildren(box, nodes)
}

function list() {
  if (!tasks) {
    updateFilters()
    return scale()
  }
  if (autoWindow) {
    const recentClaim = Math.max(
      ...matching(tasks, 'open').flatMap((t) => {
        const ends = intervals(t)
          .filter((s) => s.type === 'claimed')
          .map((s) => s.end)
        return ends.length ? ends : t.state === 'claimed' ? [now] : []
      }),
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
  renderLanes(rows)
}

function activityInWindow(event) {
  return event.type !== 'task.created' && inWindow(Date.parse(event.createdAt))
}

function activity(rows) {
  const events = rows
    .flatMap((t) => t.history.filter(activityInWindow).map((e) => ({ t, e })))
    .sort((a, b) => Date.parse(b.e.createdAt) - Date.parse(a.e.createdAt) || Number(b.e.cursor) - Number(a.e.cursor))
  const box = $('feed')
  if (!events.length) {
    if (box.children.length !== 1 || !box.firstElementChild.classList.contains('empty')) {
      box.innerHTML = '<p class="empty">No activity in this window.</p>'
    }
    return
  }
  const existing = new Map()
  for (const child of box.children) {
    if (child.classList.contains('event')) existing.set(child.id, child)
  }
  const used = new Set()
  const nodes = events.map(({ t, e }) => {
    const post = e.type === 'message.posted'
    const action = post ? (e.message.re ? 'replied to' : 'posted') : e.type.slice(5).replaceAll('_', ' ')
    const actor = e.actor?.handle ?? 'board'
    const body = post ? e.message.text : (e.type === 'task.' + t.state && t.reason) || t.message.text
    const rawKey = String(e.cursor ?? 'post-' + e.message.id)
    let id = 'event-' + rawKey
    if (used.has(id)) id += '-' + t.id
    used.add(id)
    let el = existing.get(id)
    if (!el) {
      el = document.createElement('button')
      el.className = 'event'
      el.id = id
      el.setAttribute('aria-haspopup', 'dialog')
      el.innerHTML = '<span class="by"></span><span class="action"></span><span class="excerpt"></span>'
    }
    if (el.dataset.task !== t.id) el.dataset.task = t.id
    const at = Date.parse(e.createdAt)
    const key = [actor, action, t.id, body ?? ''].join('\0')
    if (el.dataset.key !== key) {
      el.dataset.key = key
      el.firstElementChild.innerHTML = `${avatar(actor)}<b>${escapeText(actor)}</b><time></time>`
      el.children[1].textContent = `${action} #${t.id}`
      el.children[2].textContent = body ?? ''
    }
    const timeEl = el.firstElementChild.querySelector('time')
    const iso = new Date(at).toISOString()
    const title = stamp(at)
    const text = age(at)
    if (timeEl.dateTime !== iso) timeEl.dateTime = iso
    if (timeEl.title !== title) timeEl.title = title
    if (timeEl.textContent !== text) timeEl.textContent = text
    return el
  })
  reconcileChildren(box, nodes)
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

function showLoader() {
  if (!initialLoading || pourEl?.isConnected) return
  const pour = $('pourTemplate').content.firstElementChild.cloneNode(true)
  const caption = pour.querySelector('#caption')
  function nextCaption() {
    caption.textContent = captions[captionIndex++ % captions.length]
  }
  nextCaption()
  caption.addEventListener('animationiteration', nextCaption)
  $('feed').after(pour)
  pourEl = pour
}

function hideLoader() {
  pourEl?.remove()
  pourEl = undefined
}

async function read(path, signal) {
  const response = await fetch(new URL(path, base), {
    headers: { 'x-dashboard': 'read' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
  })
  if (!response.ok) throw new Error(await response.text(), { cause: response.status })
  return response.json()
}

function wait(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

function replyEventKey(e) {
  const m = e.message
  return [
    e.cursor ?? '',
    e.type,
    m.id ?? '',
    m.version ?? '',
    m.revision ?? '',
    m.editedAt ?? '',
    m.deleted ? '1' : '0',
    m.text ?? '',
  ].join('\0')
}

function lastSignature(last) {
  if (!last) return ''
  return [
    last.id ?? '',
    last.version ?? '',
    last.revision ?? '',
    last.editedAt ?? '',
    last.deleted ? '1' : '0',
    last.createdAt ?? '',
    last.text ?? '',
  ].join('\0')
}

function replyEventsFor(id, events) {
  return events.filter((e) => e.type.startsWith('message.') && e.message.re === id)
}

function hasCursorGap(from, to) {
  if (from === to) return false
  if (!/^[0-9]+$/.test(String(from ?? '')) || !/^[0-9]+$/.test(String(to ?? ''))) return true
  const delta = Number(to) - Number(from)
  return delta < 0 || delta > 100
}

function isCacheFresh(task, cached, events, cur) {
  if (!cached) return false
  if (task.replies !== cached.replyCount) return false
  if (lastSignature(task.last) !== cached.lastSig) return false
  if (hasCursorGap(cached.cursor, cur)) return false
  for (const e of replyEventsFor(task.id, events)) {
    if (!cached.seenReplyEvents.has(replyEventKey(e))) return false
  }
  return true
}

function cacheEntryFor(task, replies, cur, events) {
  return {
    replies: replies.filter(isValidReply),
    replyCount: task.replies,
    lastSig: lastSignature(task.last),
    cursor: cur,
    seenReplyEvents: new Set(replyEventsFor(task.id, events).map(replyEventKey)),
  }
}

function provisionalReplies(task, cached, events, cur) {
  const latest = task.last && !task.last.deleted && task.last.re === task.id ? task.last : null
  if (task.replies === 0) return []
  if (task.replies === 1 && latest) return [latest]
  if (!cached || hasCursorGap(cached.cursor, cur)) {
    return latest ? [latest] : []
  }
  const deletedIds = new Set()
  const editedById = new Map()
  const addedById = new Map()
  const orderedReplyEvents = replyEventsFor(task.id, events).sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || Number(a.cursor || 0) - Number(b.cursor || 0),
  )
  for (const e of orderedReplyEvents) {
    const m = e.message
    if (e.type === 'message.deleted' || m.deleted) {
      if (m.id) deletedIds.add(m.id)
    } else if (e.type === 'message.edited') {
      if (m.id) {
        if (isValidReply(m)) editedById.set(m.id, m)
        else deletedIds.add(m.id)
      }
    } else if (e.type === 'message.posted') {
      if (m.id && isValidReply(m)) addedById.set(m.id, m)
    }
  }
  const byId = new Map()
  for (const r of cached.replies) {
    if (!r || r.deleted || deletedIds.has(r.id)) continue
    byId.set(r.id, editedById.get(r.id) ?? r)
  }
  for (const [id, m] of addedById) {
    if (!deletedIds.has(id)) byId.set(id, editedById.get(id) ?? m)
  }
  if (latest && !deletedIds.has(latest.id)) {
    byId.set(latest.id, latest)
  }
  // If reply count dropped without a matching delete event, avoid showing potentially deleted replies.
  if (task.replies < byId.size) {
    return latest ? [latest] : []
  }
  return [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
}

function renderReplyArticles(replies) {
  return replies
    .filter(isValidReply)
    .reverse()
    .map((r) => {
      const author = r.author?.handle ?? r.by.actor
      return `<article><div class="by">${avatar(author)}<b>${escapeText(author)}</b>${time(Date.parse(r.createdAt))}</div><p>${escapeText(r.text ?? '')}</p></article>`
    })
}

function showUnavailable(text) {
  dialog.classList.remove('has-history')
  const box = $('detail')
  rendered.delete(box)
  box.innerHTML = `<p class="empty">${escapeText(text)}</p>`
}

function showThread(task, message, replies) {
  const info =
    task.reason || (task.state === 'claimed' ? 'Claim expires ' + stamp(task.message.task.claim.until) : '')
  const timings = intervals(task)
    .map((span) => '<li>' + spanTitle(span) + '</li>')
    .join('')
  const count =
    (task.replies > 100 ? 'Latest 100 of ' : '') + task.replies + (task.replies === 1 ? ' reply' : ' replies')
  const rows = renderReplyArticles(replies)
  const box = $('detail')
  let root = box.firstElementChild
  if (!root || !root.classList.contains('thread')) {
    box.innerHTML = `<div class="thread">
      <span class="state"></span>
      <h2></h2>
      <p class="meta"></p>
      <p data-slot="claimed" hidden></p>
      <p class="reason" hidden></p>
      <ul class="timings" hidden></ul>
      <h3></h3>
      <div id="latestReply"></div>
      <div id="olderReplies"></div>
    </div>`
    root = box.firstElementChild
  }
  const cls = 'thread ' + task.state
  if (root.className !== cls) root.className = cls
  const stateEl = root.firstElementChild
  const stateClass = 'state ' + task.state
  if (stateEl.className !== stateClass) stateEl.className = stateClass
  const stateInner = (shapes[task.state] ? icon(task.state, 13) : '') + cap(task.state)
  if (stateEl.innerHTML !== stateInner) stateEl.innerHTML = stateInner
  const h2 = root.querySelector('h2')
  const titleText = message.text || 'Task #' + task.id
  if (h2.textContent !== titleText) h2.textContent = titleText
  const meta = root.querySelector('.meta')
  const metaText = `${message.channel ?? ''} · Posted by ${message.author?.handle ?? message.by.actor} · ${stamp(message.createdAt)}`
  if (meta.textContent !== metaText) meta.textContent = metaText
  const claimed = root.querySelector('[data-slot="claimed"]')
  claimed.hidden = task.state !== 'claimed'
  const claimedText = task.state === 'claimed' ? 'Claimed by ' + task.actor : ''
  if (claimed.textContent !== claimedText) claimed.textContent = claimedText
  const reason = root.querySelector('.reason')
  reason.hidden = !info
  if (reason.textContent !== info) reason.textContent = info
  const timingList = root.querySelector('.timings')
  timingList.hidden = !timings
  if (timingList.innerHTML !== timings) timingList.innerHTML = timings
  const h3 = root.querySelector('h3')
  if (h3.textContent !== count) h3.textContent = count
  update('latestReply', rows[0] ?? '')
  update('olderReplies', rows.slice(1).join(''))
}

function updateDialogTimes() {
  for (const el of $('detail').querySelectorAll('time')) {
    const at = Date.parse(el.dateTime)
    if (Number.isFinite(at)) {
      const text = age(at)
      if (el.textContent !== text) el.textContent = text
    }
  }
}

let detailController
let detailInFlight
let threadRetry

async function thread(task) {
  $('threadId').textContent = 'Task #' + task.id
  const box = $('detail')
  const opening = box.dataset.task !== task.id
  if (opening) {
    dialog.classList.toggle('has-history', task.replies > 1)
    box.dataset.task = task.id
    box.scrollTop = 0
  } else if (task.replies > 1) {
    dialog.classList.add('has-history')
  }

  const latest = task.last && !task.last.deleted && task.last.re === task.id ? [task.last] : []
  const complete = task.replies === latest.length
  if (complete) {
    clearTimeout(threadRetry)
    threadRetry = undefined
    threadRequest++
    detailController?.abort()
    detailController = undefined
    detailInFlight = undefined
    threadCache.delete(task.id)
    showThread(task, task.message, latest)
    return
  }

  const cached = threadCache.get(task.id)
  if (isCacheFresh(task, cached, snapshotEvents, snapshotCursor)) {
    clearTimeout(threadRetry)
    threadRetry = undefined
    threadRequest++
    detailController?.abort()
    detailController = undefined
    detailInFlight = undefined
    showThread(task, task.message, cached.replies)
    return
  }

  showThread(task, task.message, provisionalReplies(task, cached, snapshotEvents, snapshotCursor))

  if (
    detailInFlight &&
    detailInFlight.id === task.id &&
    isCacheFresh(task, detailInFlight, snapshotEvents, snapshotCursor)
  ) {
    return
  }

  clearTimeout(threadRetry)
  threadRetry = undefined
  const current = ++threadRequest
  detailController?.abort()
  detailController = new AbortController()
  const requestCursor = snapshotCursor
  const requestEvents = snapshotEvents
  detailInFlight = {
    id: task.id,
    replyCount: task.replies,
    lastSig: lastSignature(task.last),
    cursor: requestCursor,
    seenReplyEvents: new Set(replyEventsFor(task.id, requestEvents).map(replyEventKey)),
  }

  try {
    const { message, replies } = await read('messages/' + task.id, detailController.signal)
    if (current !== threadRequest) return
    detailInFlight = undefined
    if (!message || typeof message !== 'object' || message.deleted || !message.task) {
      threadCache.delete(task.id)
      showUnavailable('This task is no longer available.')
      return
    }
    const latestTask = tasks?.find((t) => t.id === task.id) ?? task
    const validReplies = Array.isArray(replies) ? replies.filter(isValidReply) : []
    const displayMessage =
      typeof latestTask.message.version === 'number' && typeof message.version === 'number'
        ? latestTask.message.version > message.version
          ? latestTask.message
          : message
        : latestTask !== task
          ? latestTask.message
          : message
    threadCache.set(task.id, cacheEntryFor(latestTask, validReplies, requestCursor, requestEvents))
    showThread(latestTask, displayMessage, validReplies)
  } catch (error) {
    if (current !== threadRequest) return
    detailInFlight = undefined
    if ([401, 403].includes(error.cause)) {
      clearForAuth(error)
      return
    }
    if (error.cause === 404) {
      threadCache.delete(task.id)
      showUnavailable('This thread is unavailable.')
      return
    }
    threadRetry = setTimeout(() => {
      if (current === threadRequest && selected === task.id && !document.hidden) {
        const latestTask = tasks?.find((t) => t.id === task.id)
        if (latestTask) thread(latestTask)
        else revalidateSelected(task.id)
      }
    }, 4000)
  }
}

async function revalidateSelected(id) {
  $('threadId').textContent = 'Task #' + id
  clearTimeout(threadRetry)
  threadRetry = undefined
  const current = ++threadRequest
  detailController?.abort()
  detailController = new AbortController()
  detailInFlight = undefined
  try {
    const { message, replies } = await read('messages/' + id, detailController.signal)
    if (current !== threadRequest || selected !== id) return
    if (!message || typeof message !== 'object' || message.deleted || !message.task) {
      threadCache.delete(id)
      showUnavailable('This task is no longer available.')
      return
    }
    const validReplies = Array.isArray(replies) ? replies.filter(isValidReply) : []
    const summarized = summarize(
      { message, last: validReplies.at(-1), replies: validReplies.length },
      snapshotEvents,
    )
    if (!summarized) {
      threadCache.delete(id)
      showUnavailable('This task is no longer available.')
      return
    }
    if (validReplies.length > 1) dialog.classList.add('has-history')
    threadCache.set(id, cacheEntryFor(summarized, validReplies, snapshotCursor, snapshotEvents))
    showThread(summarized, message, validReplies)
  } catch (error) {
    if (current !== threadRequest || selected !== id) return
    if ([401, 403].includes(error.cause)) {
      clearForAuth(error)
      return
    }
    if (error.cause === 404) {
      threadCache.delete(id)
      showUnavailable('This thread is unavailable.')
      return
    }
    threadRetry = setTimeout(() => {
      if (current === threadRequest && selected === id && !document.hidden) {
        const latestTask = tasks?.find((t) => t.id === id)
        if (latestTask) thread(latestTask)
        else revalidateSelected(id)
      }
    }, 4000)
  }
}

function render() {
  list()
  if (!selected) return
  const task = tasks?.find((t) => t.id === selected)
  if (task) thread(task)
  else revalidateSelected(selected)
}

dialog.addEventListener('close', () => {
  main.querySelector('header').after($('error'))
  selected = undefined
  clearTimeout(threadRetry)
  threadRetry = undefined
  threadRequest++
  detailController?.abort()
  detailController = undefined
  detailInFlight = undefined
  delete $('detail').dataset.task
  dialog.classList.remove('has-history')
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
    const row = tasks?.find((t) => t.id === task)
    if (!row) return
    selected = task
    opener = button.id
    thread(row)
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

const AUTH_RETRY_MIN = 3000
const AUTH_RETRY_MAX = 60000
let controller, warning, authRetry
let authDelay = AUTH_RETRY_MIN
function nextAuthDelay() {
  const delay = authDelay
  authDelay = Math.min(AUTH_RETRY_MAX, authDelay * 2)
  return delay
}
function clearForAuth(error, fromFollow = false) {
  initialLoading = false
  hideLoader()
  main.removeAttribute('aria-busy')
  clearTimeout(warning)
  clearTimeout(threadRetry)
  threadRetry = undefined
  clearTimeout(authRetry)
  authRetry = undefined
  threadRequest++
  detailController?.abort()
  detailController = undefined
  detailInFlight = undefined
  tasks = undefined
  snapshotEvents = []
  snapshotCursor = undefined
  claimStarts.clear()
  threadCache.clear()
  $('lanes').replaceChildren()
  $('feed').replaceChildren()
  selected = undefined
  delete $('detail').dataset.task
  dialog.classList.remove('has-history')
  rendered.delete($('detail'))
  $('detail').replaceChildren()
  main.querySelector('header').after($('error'))
  if (dialog.open) dialog.close()
  if (picker.open) picker.close()
  if (choices.matches(':popover-open')) choices.hidePopover()
  updateFilters()
  scale()
  $('error').textContent = error.message || 'Sign-in required.'
  $('error').hidden = false
  const delay = nextAuthDelay()
  if (!fromFollow) {
    controller?.abort()
    authRetry = setTimeout(monitor, delay)
  }
  return delay
}

function monitor() {
  controller?.abort()
  clearTimeout(warning)
  clearTimeout(authRetry)
  authRetry = undefined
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
        if (page?.cursor) cursor = page.cursor
        now = Date.now()
        const lapsed = Boolean(
          tasks?.some((t) => t.state === 'claimed' && Date.parse(t.message.task.claim.until) <= now),
        )
        if (!page?.changed && !lapsed) {
          list()
          updateDialogTimes()
          continue
        }
      }
      if (initialLoading) showLoader()
      const data = await read('snapshot', signal)
      if (signal.aborted) return
      if (!data || !Array.isArray(data.tasks) || !data.cursor) throw new Error('Invalid board snapshot')
      now = Date.now()
      const events = validEvents(data.events)
      const activeClaims = new Set()
      const nextTasks = []
      for (const item of data.tasks) {
        const summarized = summarize(item, events, activeClaims)
        if (summarized) nextTasks.push(summarized)
      }
      for (const id of claimStarts.keys()) {
        if (!activeClaims.has(id)) claimStarts.delete(id)
      }
      nextTasks.sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.lastAt - a.lastAt)
      tasks = nextTasks
      snapshotEvents = events
      snapshotCursor = data.cursor
      for (const [id, cached] of threadCache) {
        if (id === selected) continue
        const task = tasks.find((t) => t.id === id)
        if (!task || !isCacheFresh(task, cached, snapshotEvents, snapshotCursor)) threadCache.delete(id)
      }
      cursor = data.cursor
      initialLoading = false
      hideLoader()
      clearTimeout(warning)
      disconnected = false
      authDelay = AUTH_RETRY_MIN
      $('error').hidden = true
      render()
      main.removeAttribute('aria-busy')
    } catch (error) {
      if (signal.aborted) return
      cursor = undefined
      let delay = 3000
      if ([401, 403].includes(error.cause)) {
        disconnected = false
        delay = clearForAuth(error, true)
      } else if (!disconnected) {
        disconnected = true
        warning = setTimeout(() => {
          main.removeAttribute('aria-busy')
          $('error').textContent = 'Board disconnected. Retrying…'
          $('error').hidden = false
        }, 30000)
      }
      await wait(delay, signal)
    }
  }
}
scale()
document.addEventListener('visibilitychange', monitor)
monitor()
