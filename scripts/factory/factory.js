const $ = (id) => document.getElementById(id)
const shapes = {
  blocked: '<circle cx="8" cy="8" r="6.3"/><path d="M6.4 6v4m3.2-4v4"/>',
  claimed: '<circle cx="8" cy="8" r="6.3" stroke-dasharray="2 3"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  completed: '<circle cx="8" cy="8" r="6.3"/><path d="m5 8 2 2 4-4"/>',
  thread: '<path d="M13.8 9.4a2 2 0 0 1-2 2H7l-4.4 3v-3a2 2 0 0 1-1-1.8V4a2 2 0 0 1 2-2h8.2a2 2 0 0 1 2 2z"/>',
  feed: '<path d="M1 8h3l2-5 4 10 2-5h3"/>',
  tick: '<path d="m4 8 3 3 5-6" stroke-width="2"/>',
  wait: '<path d="M6 5v6m4-6v6" stroke-width="2"/>',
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

const states = ['blocked', 'claimed', 'failed', 'ready', 'waiting', 'completed', 'canceled']
const escapeText = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const cap = (s) => s[0].toUpperCase() + s.slice(1)
const clock = (timestamp) =>
  new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
const day = (timestamp) => new Date(timestamp).toLocaleDateString([], { day: 'numeric', month: 'short' })
const stamp = (timestamp) => day(timestamp) + ' ' + clock(timestamp)
const stateLabel = (s) => '<span class="state ' + s + '">' + (shapes[s] ? icon(s, 13) : '') + cap(s) + '</span>'
let tasks = [],
  selected,
  filter = 'all',
  mode = 'thread',
  now,
  loading = false,
  requestId = 0
const visible = () => tasks.filter((t) => filter === 'all' || t.state === filter)
const start = () => now - Number($('range').value) * 3600000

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
    summary: expired ? 'Lease expired' : reason || 'Updated ' + age(lastAt),
  }
}

function track(t) {
  const pct = (at) => Math.max(0, Math.min(100, (100 * (at - start())) / (now - start())))
  const segment = (type, a, b) =>
    '<span class="' + type + '" style="left:' + pct(a) + '%;width:' + (pct(b) - pct(a)) + '%"></span>'
  let claim,
    blocked,
    lines = '',
    marks = ''
  for (const e of t.history) {
    const time = Date.parse(e.createdAt)
    if (e.type === 'task.claimed') claim = time
    if (
      ['task.completed', 'task.released', 'task.expired', 'task.blocked', 'task.failed', 'task.canceled'].includes(
        e.type,
      ) &&
      claim !== undefined
    ) {
      // Expiry can be recorded long after the lease ended. Its event time is not the end of the claim.
      if (e.type !== 'task.expired') lines += segment('span', claim, time)
      claim = undefined
    }
    if (e.type === 'task.blocked') blocked = time
    if (blocked !== undefined && ['task.unblocked', 'task.canceled'].includes(e.type)) {
      lines += segment('tail blocked', blocked, time)
      blocked = undefined
    }
    if (time < start() || e.type === 'task.created') continue
    const mark = { 'task.blocked': 'wait', 'task.completed': 'tick' }[e.type]
    const name = e.type === 'task.claimed' ? 'start' : mark ? 'end' : ''
    marks += `<span class="mark ${name}" title="${stamp(time)} · ${escapeText(e.type)}" style="left:${pct(time)}%">${mark ? icon(mark, 14) : ''}</span>`
  }
  if (claim !== undefined && t.state === 'claimed') lines += segment('span', claim, now)
  if (blocked !== undefined && t.state === 'blocked') lines += segment('tail blocked', blocked, now)
  return '<span class="track" aria-hidden="true">' + lines + marks + '</span>'
}

function timeline() {
  const from = start()
  const format = $('range').value === '168' ? day : clock
  $('scale').innerHTML = [0, 25, 50, 75, 100]
    .map(
      (p) =>
        '<span style="left:' + p + '%">' + (p === 100 ? 'Now' : format(from + ((now - from) * p) / 100)) + '</span>',
    )
    .join('')
  $('filters').innerHTML = ['all', ...states]
    .map((s) => {
      const count = tasks.filter((t) => s === 'all' || t.state === s).length
      if (!count && s !== 'all' && s !== filter) return ''
      const symbol = shapes[s] ? `<span class="state ${s}">${icon(s, 14)}</span>` : ''
      return `<button data-filter="${s}" aria-pressed="${s === filter}">${symbol}${cap(s)} <span class="count">${count}</span></button>`
    })
    .join('')
  $('lanes').innerHTML =
    visible()
      .map((t) => {
        const name = escapeText(t.actor).replaceAll('/', '/<wbr>')
        const attribution = t.showAuthor ? '<span class="attribution">Posted by</span>' : ''
        const avatar = Array.from(t.actor).reduce((sum, c) => sum + c.charCodeAt(0), 0) % pixel.length
        return `<button class="lane ${t.state}" data-task="${t.id}" aria-pressed="${t.id === selected && mode === 'thread'}" aria-controls="detail">
          <span class="who">${bot(avatar)}<span>${attribution}<span class="name">${name}</span>${stateLabel(t.state)}</span></span>
          <span><span class="subject">${escapeText(t.message.text || '#' + t.id)}</span><span class="sub">${escapeText(t.summary)}</span></span>
          ${track(t)}
        </button>`
      })
      .join('') || '<p class="empty">No matching tasks.</p>'
  $('doneKey').innerHTML = icon('completed', 13) + 'Completed'
}

function eventRow(at, who, text, id) {
  const body = `<time>${stamp(at)}</time><span><b>${escapeText(who)}</b>${escapeText(text)}</span>`
  return id ? `<button class="event" data-task="${id}">${body}</button>` : `<div class="event">${body}</div>`
}

async function read(path) {
  const response = await fetch(path, { headers: { 'x-factory': 'read' }, signal: AbortSignal.timeout(35000) })
  if (!response.ok) throw new Error(await response.text())
  return response.json()
}
async function detail() {
  const current = ++requestId
  $('switch').innerHTML = ['thread', 'feed']
    .map(
      (k) =>
        `<button data-view="${k}" aria-pressed="${k === mode}">${icon(k)}${k === 'thread' ? 'Task thread' : 'Activity feed'}</button>`,
    )
    .join('')
  const box = $('detail')
  if (mode === 'feed') {
    const events = visible()
      .flatMap((t) => t.history.map((e) => ({ t, e })))
      .filter(({ e }) => Date.parse(e.createdAt) >= start())
    events.sort((a, b) => Date.parse(b.e.createdAt) - Date.parse(a.e.createdAt))
    box.innerHTML =
      events
        .map(({ e, t }) =>
          eventRow(
            e.createdAt,
            e.actor?.handle ?? 'board',
            '#' + t.id + ' ' + (e.type === 'message.posted' ? e.message.text : e.type.slice(5)),
            t.id,
          ),
        )
        .join('') || 'No recent events for these tasks.'
    return
  }
  const t = tasks.find((t) => t.id === selected)
  if (!t) {
    box.textContent = 'Select a task to read its thread.'
    return
  }
  if (box.dataset.task !== selected || !box.querySelector('h2')) box.textContent = 'Loading thread…'
  try {
    const { message, replies } = await read('/messages/' + selected)
    if (current !== requestId) return
    if (message.deleted || !message.task) {
      box.textContent = 'This task is no longer available.'
      return
    }
    box.dataset.task = t.id
    const info = t.reason || (t.state === 'claimed' ? 'Claim expires ' + stamp(t.message.task.claim.until) : '')
    const author = escapeText(message.author?.handle ?? message.by.actor)
    const count = (t.replies > 100 ? 'Latest 100 of ' : '') + t.replies + (t.replies === 1 ? ' reply' : ' replies')
    const rows = replies
      .reverse()
      .filter((r) => !r.deleted)
      .map((r) => eventRow(r.createdAt, r.author?.handle ?? r.by.actor, r.text))
    box.innerHTML = `
      <div class="meta">#${t.id} · ${escapeText(message.channel)}</div>
      <div class="head"><h2>${escapeText(message.text || 'Task #' + t.id)}</h2>${stateLabel(t.state)}</div>
      ${info ? `<div class="question ${t.state}">${escapeText(info)}</div>` : ''}
      ${t.state === 'claimed' ? `<p class="note">Claimed by ${escapeText(t.actor)}</p>` : ''}
      <p class="note">Posted by ${author} · ${stamp(message.createdAt)}</p>
      <p class="note">${count}</p>
      ${rows.join('')}`
  } catch (error) {
    if (current === requestId) box.textContent = error.message
  }
}
function render() {
  const focus = document.activeElement
  const key = ['filter', 'view', 'task'].find((k) => focus.dataset[k])
  timeline()
  detail()
  if (key) document.querySelector(`[data-${key}="${focus.dataset[key]}"]`)?.focus({ preventScroll: true })
}
async function refresh() {
  if (loading) return
  loading = true
  $('refresh').disabled = true
  $('refresh').textContent = 'Refreshing…'
  try {
    const data = await read('/snapshot')
    now = Date.now()
    tasks = data.tasks
      .filter((t) => t.message.task && !t.message.deleted)
      .map((t) => summarize(t, data.events))
      .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.lastAt - a.lastAt)
    if (!visible().some((t) => t.id === selected)) selected = visible()[0]?.id
    document.querySelector('.slash').hidden = false
    $('org').textContent = new URL(data.board).host
    $('connection').textContent = 'Read only · ' + data.board + ' · Refreshes every 30 seconds while visible.'
    $('updated').textContent = 'Updated ' + clock(now)
    $('error').hidden = true
    document.querySelector('.layout').hidden = false
    render()
  } catch (error) {
    requestId++
    tasks = []
    document.querySelector('.layout').hidden = true
    for (const id of ['filters', 'lanes', 'detail', 'connection', 'updated']) $(id).replaceChildren()
    $('error').hidden = false
    $('error').textContent = error.message
  } finally {
    loading = false
    $('refresh').disabled = false
    $('refresh').textContent = 'Refresh'
  }
}
document.addEventListener('click', (e) => {
  const button = e.target.closest('button')
  if (!button) return
  const { task, filter: next, view } = button.dataset
  if (next) {
    filter = next
    selected = visible()[0]?.id
  } else if (task) {
    selected = task
    mode = 'thread'
  } else if (view) mode = view
  else return
  render()
  if (task) {
    $('side').scrollTop = 0
    if (window.innerWidth < 1088) $('side').scrollIntoView({ block: 'start' })
  }
  if (task && !e.detail) $('switch').firstElementChild.focus()
})
$('range').onchange = () => {
  if (!$('error').hidden) return
  if (now) render()
}
$('refresh').onclick = refresh
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh()
})
setInterval(() => {
  if (!document.hidden) refresh()
}, 30000)
refresh()
