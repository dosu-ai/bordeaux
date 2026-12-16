import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

let browser
before(async () => {
  browser = await chromium.launch({ channel: 'chrome' })
})
after(async () => {
  await browser?.close()
})

async function openPage(t, handler, { fixedTime, installClock } = {}) {
  const context = await browser.newContext()
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  if (installClock != null) {
    await page.clock.install({ time: installClock - 1000 })
    await page.clock.pauseAt(installClock)
  } else if (fixedTime != null) await page.clock.setFixedTime(fixedTime)
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname
    const handled = await handler(route, path)
    if (handled !== false) return
    const file = path === '/' ? 'index.html' : path.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
  })
  return page
}

const actor = { id: '1', handle: 'dev/agent' }
function makeTask(
  now,
  id,
  state,
  { text = 'Check the build', createdAgo = 120, claim, epoch, reason, replies = 0, last } = {},
) {
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  return {
    message: {
      id,
      text,
      by: { actor: actor.id },
      author: actor,
      channel: 'dev',
      createdAt: ago(createdAgo),
      task: {
        state,
        ...(epoch != null ? { epoch } : {}),
        ...(claim ? { claim } : {}),
        ...(reason ? { blocked: { reason } } : {}),
      },
    },
    replies,
    ...(last ? { last } : {}),
  }
}

function makeEvent(now, type, minutesAgo, message, cursor) {
  return {
    type,
    createdAt: new Date(now - minutesAgo * 60000).toISOString(),
    message,
    actor,
    cursor: String(cursor),
  }
}

test('Dashboard distinguishes claims, waits and missing history on one time scale', async (t) => {
  const context = await browser.newContext()
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const now = Date.parse('2026-01-01T12:00:00Z')
  await page.clock.setFixedTime(now)
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const actor = { id: '1', handle: 'dev/agent' }
  const tasks = []
  const events = []
  function task(id, state, changes, reason) {
    const message = {
      id,
      text: 'Check the build',
      by: { actor: actor.id },
      author: actor,
      channel: 'dev',
      createdAt: ago(120),
      task: { state, blocked: reason && { reason } },
    }
    tasks.push({ message, replies: 0 })
    for (const [action, minutes] of changes) {
      events.push({
        type: 'task.' + action,
        createdAt: ago(minutes),
        message,
        actor,
        cursor: String(events.length + 1),
      })
    }
  }
  task(
    '1',
    'blocked',
    [
      ['claimed', 75],
      ['blocked', 15],
    ],
    'Waiting on review',
  )
  task('2', 'completed', [
    ['claimed', 50],
    ['unblocked', 25],
    ['claimed', 20],
    ['blocked', 18],
    ['unblocked', 16],
    ['claimed', 14],
    ['released', 13],
    ['claimed', 12],
    ['expired', 11],
    ['claimed', 11],
    ['completed', 10],
  ])
  task('3', 'completed', [['completed', 8]])
  task('4', 'blocked', [['blocked', 115]], 'Needs an owner')
  task('5', 'ready', [
    ['claimed', 30 + 57 / 60],
    ['released', 30 + 9 / 60],
    ['claimed', 30 + 1 / 60],
    ['expired', 30],
  ])
  task('6', 'waiting', [['created', 15]])
  task('7', 'canceled', [['canceled', 10]])
  task('8', 'failed', [['failed', 10]])
  task('9', 'claimed', [['claimed', 5]])
  tasks.at(-1).message.task.claim = { actor: actor.id, until: ago(-30) }
  const latest = { id: '11', re: '1', text: 'Latest reply', by: { actor: actor.id }, author: actor, createdAt: ago(65) }
  const older = { ...latest, id: '10', text: 'Older reply', createdAt: ago(70) }
  tasks[0].last = latest
  tasks[0].replies = 2
  tasks.at(-1).last = { ...latest, id: '12', re: '9' }
  tasks.at(-1).replies = 1
  const threadReads = []
  const snapshot = Promise.withResolvers()
  const thread = Promise.withResolvers()
  await page.route('**/*', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/snapshot') {
      await snapshot.promise
      return route.fulfill({ json: { tasks, events, cursor: '10' } })
    }
    if (path.startsWith('/messages/')) {
      threadReads.push(path)
      if (path !== '/messages/1') return route.abort()
      await thread.promise
      return route.fulfill({ json: { message: tasks[0].message, replies: [older, latest] } })
    }
    if (path.startsWith('/changes/')) return route.abort()
    const file = path === '/' ? 'index.html' : path.slice(1)
    return route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
  })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('https://dashboard.test/')
  assert.ok(await page.isVisible('#ruler'))
  const pour = page.locator('#pour')
  assert.ok(await pour.isVisible())
  assert.ok(await page.isVisible('#caption'))
  assert.ok(await pour.evaluate((el) => el.getAnimations({ subtree: true }).length > 0))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await pour.evaluate((el) => el.getAnimations({ subtree: true }).length), 0)
  assert.equal(await page.isVisible('.empty'), false)
  await page.click('[data-filter="closed"]')
  assert.equal(await page.getAttribute('[data-filter="closed"]', 'aria-pressed'), 'true')
  assert.equal(await page.isVisible('#scopes .count'), false)
  await page.click('[data-filter="open"]')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await pour.evaluate((el) => el.getAnimations({ subtree: true }).forEach((animation) => animation.pause()))
  snapshot.resolve()
  await page.waitForSelector('#task-1')
  assert.equal(await pour.count(), 0)
  const open = page.getByRole('button', { name: /^Open / })
  const closed = page.getByRole('button', { name: /^Closed / })
  const choices = page.locator('#statusChoices')
  const choose = async (status) => {
    await page.click('#statusButton')
    await choices.locator(`[data-filter="${status}"]`).click()
    assert.equal(await choices.isVisible(), false)
  }
  assert.equal(await open.getAttribute('aria-pressed'), 'true')
  assert.equal(await open.locator('.count').textContent(), '4')
  assert.equal(await closed.locator('.count').textContent(), '4')
  await closed.click()
  assert.deepEqual(await page.locator('.lane').evaluateAll((rows) => rows.map((r) => r.dataset.task).sort()), [
    '2',
    '3',
    '7',
    '8',
  ])
  await page.keyboard.press('f')
  await choices.locator('button:focus').waitFor()
  await page.keyboard.press('End')
  assert.equal(await choices.locator('button:focus').getAttribute('data-filter'), 'canceled')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#statusButton:focus')
  assert.equal(await closed.getAttribute('aria-pressed'), 'true')
  await open.click()
  assert.deepEqual(await page.locator('.lane').evaluateAll((rows) => rows.map((r) => r.dataset.task).sort()), [
    '1',
    '5',
    '6',
    '9',
  ])
  await page.click('button[data-view="feed"]')
  assert.equal(await page.locator('.event[data-task="2"]').count(), 0)
  assert.equal(await page.locator('.event[data-task="9"]').count(), 1)
  await choose('completed')
  assert.equal(await page.locator('.event[data-task="2"]').count(), 11)
  await page.click('button[data-view="tasks"]')
  assert.equal(await page.locator('.lane').count(), 2)
  await choose('all')
  assert.equal(await page.locator('.lane').count(), 8)
  const lane = page.locator('#task-1')
  const completed = page.locator('#task-2')
  const purple = await completed.locator('.state').evaluate((el) => getComputedStyle(el).color)
  const bar = completed.locator('.bar')
  assert.equal(await bar.count(), 1)
  assert.equal(await bar.evaluate((el) => getComputedStyle(el).backgroundColor), purple)
  assert.equal(await bar.innerText(), '10m 0s')
  assert.equal(await page.locator('#task-5 .bar').innerText(), '57s')
  assert.equal(await lane.locator('.bar').innerText(), '1h 0m')
  assert.equal(await page.locator('#task-9 .bar').innerText(), '5m 0s')
  assert.equal(await page.locator('#task-3 .bar').count(), 0)
  assert.equal(await page.locator('#task-3 .point').count(), 1)
  assert.equal(await page.locator('#task-4').count(), 0)
  assert.equal(await page.locator('#older').count(), 0)
  assert.match(await page.innerText('#task-5'), /Lease expired/)
  for (const width of [320, 390, 768, 1280, 1333]) {
    await page.setViewportSize({ width, height: 800 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    assert.equal(await page.locator('#tasks').evaluate((el) => el.scrollWidth === el.clientWidth), true)
    assert.equal(await page.isVisible('#feed'), false)
    const track = await completed.locator('.track').boundingBox()
    const span = await bar.boundingBox()
    assert.ok(Math.abs(span.x + span.width / 2 - (track.x + track.width * 0.75)) < 1)
    if (width >= 1280) assert.ok(Math.abs(span.width - track.width / 6) < 1)
    for (const id of ['1', '2', '5', '9']) {
      const row = page.locator('#task-' + id + ' .track')
      assert.equal(await row.locator(':scope > :visible:not(.sr)').count(), 1)
      const fits = await row.locator('.bar').evaluate((el) => {
        const track = el.parentElement.getBoundingClientRect()
        const bar = el.getBoundingClientRect()
        const range = document.createRange()
        range.selectNodeContents(el)
        const text = range.getBoundingClientRect()
        return (
          bar.left >= track.left &&
          bar.right <= track.right &&
          text.width > 0 &&
          text.left >= bar.left &&
          text.right <= bar.right &&
          text.top >= bar.top &&
          text.bottom <= bar.bottom
        )
      })
      assert.ok(fits)
    }
  }
  for (const id of ['5', '9', '9']) {
    await page.click('#task-' + id)
    assert.equal(await pour.count(), 0)
    assert.equal(await page.innerText('.thread h3'), id === '5' ? '0 replies' : '1 reply')
    if (id === '9') assert.equal(await page.innerText('.thread article p'), 'Latest reply')
    await page.keyboard.press('Escape')
    await page.waitForSelector('#task-' + id + ':focus')
  }
  await lane.click()
  assert.match(await page.innerText('.thread'), /Waiting on review/)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Latest reply'])
  assert.equal(await pour.count(), 0)
  const title = await page.locator('.thread h2').elementHandle()
  const top = (await title.boundingBox()).y
  const bounds = await page.locator('#thread').boundingBox()
  thread.resolve()
  await page.locator('.thread article').nth(1).waitFor()
  assert.equal(await title.evaluate((el) => el.isConnected), true)
  assert.equal((await title.boundingBox()).y, top)
  assert.deepEqual(await page.locator('#thread').boundingBox(), bounds)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Latest reply', 'Older reply'])
  await page.keyboard.press('Escape')
  await page.waitForSelector('#task-1:focus')
  await lane.click()
  assert.equal(await page.locator('.thread article').count(), 2)
  await page.keyboard.press('Escape')
  await page.waitForSelector('#task-1:focus')
  assert.deepEqual(threadReads, ['/messages/1'])
  await choose('blocked')
  await page.click('#windowButton')
  await page.click('[data-minutes="360"]')
  assert.equal(await page.locator('.lane').count(), 2)
  assert.equal(await page.locator('#task-4 .bar').count(), 1)
  await page.click('button[data-view="feed"]')
  assert.equal(await page.isVisible('#tasks'), false)
  assert.equal(await page.locator('.event[data-task="2"]').count(), 0)
  assert.equal(await page.locator('.event[data-task="1"]').count(), 4)
  await page.click('#windowButton')
  await page.fill('#amount', '0')
  await page.click('#apply')
  assert.ok(await page.isVisible('#windowPicker'))
  await page.fill('#amount', '23')
  await page.selectOption('#unit', '1')
  await page.click('#apply')
  assert.equal(await page.locator('.event').count(), 1)
  assert.equal(await page.textContent('#selection .count'), '1')
  await page.click('#clearStatus')
  assert.equal(await open.getAttribute('aria-pressed'), 'true')
  await page.reload()
  await page.waitForSelector('#task-1')
  assert.equal(await page.textContent('#windowLabel'), 'Last 23 min')
  assert.equal(await page.locator('.lane').count(), 3)
  await page.click('#windowButton')
  await page.fill('#amount', '1')
  await page.click('#apply')
  assert.equal(await page.locator('.lane').count(), 1)
  assert.equal(await page.locator('#task-9 .bar').textContent(), '1m 0s')
  await page.click('button[data-view="feed"]')
  assert.equal(await open.locator('.count').textContent(), '0')
  assert.equal(await page.locator('.event').count(), 0)
  await page.click('button[data-view="tasks"]')
  await choose('blocked')
  assert.equal(await page.locator('.lane').count(), 0)
})

test('Dashboard keeps one pour across initial retries and hides it when data arrives', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const task1 = makeTask(now, '1', 'claimed', { epoch: 1, claim: { actor: actor.id, until: ago(-30) } })
  const events1 = [makeEvent(now, 'task.claimed', 5, task1.message, 1)]
  let snapshotCalls = 0
  let secondSnapshot = Promise.withResolvers()
  let thirdSnapshot = Promise.withResolvers()
  let nextChange = Promise.withResolvers()
  let bgSnapshot = Promise.withResolvers()
  let secondStarted = Promise.withResolvers()
  let thirdStarted = Promise.withResolvers()
  let bgStarted = Promise.withResolvers()

  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') {
        snapshotCalls++
        if (snapshotCalls === 1) return route.fulfill({ status: 502, body: 'Temporary failure' })
        if (snapshotCalls === 2) {
          secondStarted.resolve()
          await secondSnapshot.promise
          return route.fulfill({ status: 502, body: 'Still failing' })
        }
        if (snapshotCalls === 3) {
          thirdStarted.resolve()
          await thirdSnapshot.promise
          return route.fulfill({ json: { tasks: [task1], events: events1, cursor: '10' } })
        }
        bgStarted.resolve()
        await bgSnapshot.promise
        return route.fulfill({ json: { tasks: [task1], events: events1, cursor: '11' } })
      }
      if (path.startsWith('/changes/')) {
        const res = await nextChange.promise
        nextChange = Promise.withResolvers()
        return route.fulfill({ json: res })
      }
      return false
    },
    { installClock: now },
  )

  const firstFailure = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/snapshot' && res.status() === 502,
  )
  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#pour')
  assert.equal(await page.locator('#pour').count(), 1)
  await page.evaluate(() => {
    window.__initialPour = document.getElementById('pour')
  })
  await firstFailure
  await page.evaluate(() => Promise.resolve())

  await page.clock.runFor(3000)
  await secondStarted.promise
  assert.equal(snapshotCalls, 2)
  assert.equal(await page.locator('#pour').count(), 1)
  assert.equal(await page.evaluate(() => document.getElementById('pour') === window.__initialPour), true)

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await thirdStarted.promise
  assert.equal(await page.locator('#pour').count(), 1)
  assert.equal(await page.evaluate(() => document.getElementById('pour') === window.__initialPour), true)

  secondSnapshot.resolve()
  thirdSnapshot.resolve()
  await page.waitForSelector('#task-1')
  assert.equal(await page.locator('#pour').count(), 0)

  nextChange.resolve({ cursor: '11', changed: true })
  await bgStarted.promise
  assert.equal(await page.locator('#pour').count(), 0)
  bgSnapshot.resolve()
  await page.waitForSelector('#task-1')
  assert.equal(await page.locator('#pour').count(), 0)

  let authCalls = 0
  let authSecond = Promise.withResolvers()
  const authPage = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') {
        authCalls++
        if (authCalls === 2) authSecond.resolve()
        return route.fulfill({ status: 401, body: 'Sign in required' })
      }
      return false
    },
    { installClock: now },
  )
  await authPage.goto('https://dashboard.test/')
  await authPage.waitForSelector('#error:not([hidden])')
  assert.equal(await authPage.locator('#pour').count(), 0)
  assert.equal(await authPage.textContent('#error'), 'Sign in required')
  await authPage.clock.runFor(3000)
  await authSecond.promise
  assert.ok(authCalls >= 2)
  assert.equal(await authPage.locator('#pour').count(), 0)
})

test('Idle ticks preserve rows, clip elapsed time and recheck expired leases', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const task1 = makeTask(now, '1', 'claimed', { epoch: 1, claim: { actor: actor.id, until: ago(-35) } })
  const reply2 = { id: '20', re: '2', text: 'Done note', by: { actor: actor.id }, author: actor, createdAt: ago(30) }
  const task2 = makeTask(now, '2', 'completed', { replies: 1, last: reply2 })
  const events = [
    makeEvent(now, 'task.claimed', 5, task1.message, 1),
    makeEvent(now, 'task.claimed', 55, task2.message, 2),
    makeEvent(now, 'task.completed', 45, task2.message, 3),
    makeEvent(now, 'message.posted', 30, reply2, 4),
  ]

  let snapshotCount = 0
  let changeGate = Promise.withResolvers()
  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') {
        snapshotCount++
        if (snapshotCount === 1) {
          return route.fulfill({ json: { tasks: [task1, task2], events, cursor: '10' } })
        }
        const renewed = makeTask(now, '1', 'claimed', { epoch: 1, claim: { actor: actor.id, until: ago(-90) } })
        return route.fulfill({ json: { tasks: [renewed, task2], events, cursor: '11' } })
      }
      if (path.startsWith('/changes/')) {
        const res = await changeGate.promise
        changeGate = Promise.withResolvers()
        return route.fulfill({ json: res })
      }
      return false
    },
    { fixedTime: now },
  )

  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#task-1')
  await page.click('#statusButton')
  await page.click('#statusChoices [data-filter="all"]')
  assert.equal(await page.locator('#task-1 .bar').textContent(), '5m 0s')
  assert.equal(await page.locator('#task-2 .bar').textContent(), '10m 0s')

  await page.evaluate(() => {
    window.__lane1 = document.getElementById('task-1')
    window.__bar1 = document.querySelector('#task-1 .bar')
    window.__lane2 = document.getElementById('task-2')
    window.__bar2 = document.querySelector('#task-2 .bar')
  })

  await page.clock.setFixedTime(now + 10 * 60000)
  changeGate.resolve({ cursor: '10', changed: false })
  await page.waitForFunction(() => document.querySelector('#task-1 .bar')?.textContent === '15m 0s')
  assert.equal(await page.locator('#task-2 .bar').textContent(), '5m 0s')
  assert.equal(await page.locator('#task-1 time').textContent(), '15m ago')
  assert.equal(
    await page.evaluate(
      () =>
        document.getElementById('task-1') === window.__lane1 &&
        document.querySelector('#task-1 .bar') === window.__bar1 &&
        document.getElementById('task-2') === window.__lane2 &&
        document.querySelector('#task-2 .bar') === window.__bar2,
    ),
    true,
  )

  // The interval is gone, but the reply still falls inside the window.
  await page.clock.setFixedTime(now + 20 * 60000)
  changeGate.resolve({ cursor: '10', changed: false })
  await page.waitForSelector('#task-2 .point')
  assert.equal(await page.locator('#task-2 .bar').count(), 0)
  assert.equal(await page.evaluate(() => document.getElementById('task-2') === window.__lane2), true)
  assert.equal(await page.locator('#task-1 .bar').textContent(), '25m 0s')

  await page.click('button[data-view="feed"]')
  await page.waitForSelector('#event-1')
  assert.equal(await page.locator('#event-4').count(), 1)
  await page.evaluate(() => {
    window.__ev1 = document.getElementById('event-1')
  })
  await page.clock.setFixedTime(now + 31 * 60000)
  changeGate.resolve({ cursor: '10', changed: false })
  await page.waitForFunction(() => !document.getElementById('event-4'))
  assert.equal(await page.evaluate(() => document.getElementById('event-1') === window.__ev1), true)
  assert.equal(await page.locator('#event-1 time').textContent(), '36m ago')

  await page.click('button[data-view="tasks"]')
  assert.equal(await page.locator('#task-2').count(), 0)
  assert.equal(await page.locator('#task-1').count(), 1)
  assert.equal(snapshotCount, 1)

  // A renewal is invisible to the event wait. Recheck the lease at its old deadline.
  await page.clock.setFixedTime(now + 36 * 60000)
  changeGate.resolve({ cursor: '10', changed: false })
  await page.waitForFunction(() => document.querySelector('#task-1 .bar')?.textContent === '41m 0s')
  assert.equal(snapshotCount, 2)
})

test('A claim keeps its start only until its epoch changes', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const t1Ep1 = makeTask(now, '1', 'claimed', { epoch: 1, claim: { actor: actor.id, until: ago(-60) } })
  const t2Unknown = makeTask(now, '2', 'claimed', { epoch: 1, claim: { actor: actor.id, until: ago(-60) } })

  let snap = 0
  let changeGate = Promise.withResolvers()
  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') {
        snap++
        if (snap === 1) {
          return route.fulfill({
            json: {
              tasks: [t1Ep1, t2Unknown],
              events: [makeEvent(now, 'task.claimed', 5, t1Ep1.message, 1)],
              cursor: '10',
            },
          })
        }
        if (snap === 2) {
          // The original claim is now older than the last 100 events.
          return route.fulfill({
            json: { tasks: [t1Ep1, t2Unknown], events: [], cursor: '120' },
          })
        }
        if (snap === 3) {
          // The same actor claimed the task again.
          const t1Ep2 = makeTask(now, '1', 'claimed', { epoch: 2, claim: { actor: actor.id, until: ago(-90) } })
          return route.fulfill({
            json: { tasks: [t1Ep2], events: [], cursor: '240' },
          })
        }
        return route.fulfill({ json: { tasks: [], events: [], cursor: '250' } })
      }
      if (path.startsWith('/changes/')) {
        const res = await changeGate.promise
        changeGate = Promise.withResolvers()
        return route.fulfill({ json: res })
      }
      return false
    },
    { fixedTime: now },
  )

  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#task-1')
  assert.equal(await page.locator('#task-1 .bar').textContent(), '5m 0s')
  assert.equal(await page.locator('#task-2 .bar').textContent(), 'Start unknown')

  const jade = await page.locator('#task-2 .state').evaluate((el) => getComputedStyle(el).color)
  assert.equal(await page.locator('#task-2 .bar').evaluate((el) => getComputedStyle(el).backgroundColor), jade)
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    const geom = await page.locator('#task-2 .bar').evaluate((el) => {
      const track = el.parentElement.getBoundingClientRect()
      const bar = el.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(el)
      const text = range.getBoundingClientRect()
      return {
        pinnedRight: Math.abs(bar.right - track.right) < 1,
        withinTrack: bar.left >= track.left - 0.5 && bar.right <= track.right + 0.5,
        textFits: text.left >= bar.left && text.right <= bar.right && text.width > 0,
      }
    })
    assert.deepEqual(geom, { pinnedRight: true, withinTrack: true, textFits: true })
  }

  await page.click('#task-2')
  assert.equal(await page.locator('.thread .timings:not([hidden])').count(), 0)
  await page.keyboard.press('Escape')

  await page.clock.setFixedTime(now + 5 * 60000)
  changeGate.resolve({ cursor: '120', changed: true })
  await page.waitForFunction(() => document.querySelector('#task-1 .bar')?.textContent === '10m 0s')

  await page.clock.setFixedTime(now + 10 * 60000)
  changeGate.resolve({ cursor: '240', changed: true })
  await page.waitForFunction(() => document.querySelector('#task-1 .bar')?.textContent === 'Start unknown')
  assert.equal(await page.locator('#task-2').count(), 0)
})

test('The F shortcut respects modifiers, dialogs and form controls', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const task1 = makeTask(now, '1', 'ready', { createdAgo: 5 })
  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') return route.fulfill({ json: { tasks: [task1], events: [], cursor: '1' } })
      if (path.startsWith('/changes/')) return route.abort()
      return false
    },
    { fixedTime: now },
  )

  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#task-1')
  const choices = page.locator('#statusChoices')

  await page.keyboard.press('Shift+F')
  await choices.locator('button:focus').waitFor()
  assert.equal(await choices.isVisible(), true)
  await page.keyboard.press('Escape')
  assert.equal(await choices.isVisible(), false)

  for (const combo of ['Control+f', 'Alt+f', 'Meta+f', 'Control+Shift+F']) {
    await page.keyboard.press(combo)
    assert.equal(await choices.isVisible(), false)
  }

  await page.click('#windowButton')
  await page.focus('#amount')
  await page.keyboard.press('f')
  await page.keyboard.press('Shift+F')
  assert.equal(await choices.isVisible(), false)
  await page.click('#cancel')

  await page.evaluate(() => {
    const input = document.createElement('input')
    input.id = 'test-input'
    const editable = document.createElement('div')
    editable.id = 'test-editable'
    editable.contentEditable = 'true'
    document.body.append(input, editable)
  })
  await page.focus('#test-input')
  await page.keyboard.press('f')
  await page.keyboard.press('Shift+F')
  assert.equal(await choices.isVisible(), false)
  await page.focus('#test-editable')
  await page.keyboard.press('f')
  await page.keyboard.press('Shift+F')
  assert.equal(await choices.isVisible(), false)
})

test('An open thread survives leaving the snapshot and clears on 404', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const reply1 = { id: '10', re: '1', text: 'First reply', by: { actor: actor.id }, author: actor, createdAt: ago(20) }
  const reply2 = { id: '11', re: '1', text: 'Second reply', by: { actor: actor.id }, author: actor, createdAt: ago(10) }
  const task1 = makeTask(now, '1', 'ready', { text: 'Initial title', createdAgo: 30, replies: 2, last: reply2 })
  const task2 = makeTask(now, '2', 'ready', { text: 'Other task', createdAgo: 5 })

  let snap = 0
  let msgCalls = 0
  let changeGate = Promise.withResolvers()
  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') {
        snap++
        if (snap === 1) return route.fulfill({ json: { tasks: [task1, task2], events: [], cursor: '10' } })
        return route.fulfill({ json: { tasks: [task2], events: [], cursor: String(10 + snap) } })
      }
      if (path === '/messages/1') {
        msgCalls++
        if (msgCalls === 1) return route.fulfill({ json: { message: task1.message, replies: [reply1, reply2] } })
        if (msgCalls === 2) {
          const updated = { ...task1.message, text: 'Revalidated title' }
          const reply3 = {
            id: '12',
            re: '1',
            text: 'Fresh reply',
            by: { actor: actor.id },
            author: actor,
            createdAt: ago(1),
          }
          return route.fulfill({ json: { message: updated, replies: [reply1, reply2, reply3] } })
        }
        return route.fulfill({ status: 404, body: 'Not found' })
      }
      if (path.startsWith('/changes/')) {
        const res = await changeGate.promise
        changeGate = Promise.withResolvers()
        return route.fulfill({ json: res })
      }
      return false
    },
    { fixedTime: now },
  )

  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#task-1')
  await page.click('#task-1')
  await page.waitForFunction(() => document.querySelectorAll('.thread article').length === 2)

  changeGate.resolve({ cursor: '12', changed: true })
  await page.waitForFunction(() => document.querySelector('.thread h2')?.textContent === 'Revalidated title')
  assert.equal(await page.evaluate(() => document.getElementById('thread').open), true)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), [
    'Fresh reply',
    'Second reply',
    'First reply',
  ])

  changeGate.resolve({ cursor: '13', changed: true })
  await page.waitForFunction(() =>
    document.getElementById('detail')?.textContent.includes('This thread is unavailable.'),
  )
  assert.equal(await page.evaluate(() => document.getElementById('thread').open), true)
  assert.equal(await page.locator('.thread article').count(), 0)
  assert.equal(await page.locator('#task-2').count(), 1)
  assert.equal(await page.locator('#error').isVisible(), false)
})

test('Malformed tasks leave the rest of the board visible', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const valid = makeTask(now, '1', 'ready', { text: 'Valid task', createdAgo: 5 })
  const malformed = [
    null,
    {},
    { message: null },
    {
      message: {
        id: 'not-numeric',
        text: 'Bad ID',
        by: { actor: '1' },
        createdAt: new Date(now).toISOString(),
        task: { state: 'ready' },
      },
    },
    {
      message: {
        id: '2',
        text: 'Unknown state',
        by: { actor: '1' },
        createdAt: new Date(now).toISOString(),
        task: { state: 'mystery' },
      },
    },
    {
      message: {
        id: '3',
        text: 'Missing claim',
        by: { actor: '1' },
        createdAt: new Date(now).toISOString(),
        task: { state: 'claimed', claim: null },
      },
    },
    {
      message: {
        id: '4',
        text: 'Bad claim until',
        by: { actor: '1' },
        createdAt: new Date(now).toISOString(),
        task: { state: 'claimed', claim: { actor: '1', until: 'not-a-date' } },
      },
    },
    { ...valid, message: { ...valid.message, id: '5', createdAt: 'nope' } },
    { ...valid, replies: '<b>invalid count</b>' },
  ]

  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') return route.fulfill({ json: { tasks: malformed, events: [], cursor: '10' } })
      if (path.startsWith('/changes/')) return route.abort()
      return false
    },
    { fixedTime: now },
  )

  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#task-1')
  assert.equal(await page.locator('.lane').count(), 1)
  assert.equal(await page.locator('#pour').count(), 0)
  assert.equal(await page.locator('#error').isVisible(), false)
  assert.equal(
    await page
      .getByRole('button', { name: /^Open / })
      .locator('.count')
      .textContent(),
    '1',
  )
  await page.click('#task-1')
  assert.equal(await page.textContent('#detail h3'), '0 replies')
  assert.equal(await page.locator('#detail h3 b').count(), 0)
})

test('Thread access errors clear both views and the dialog before recovery', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const reply1 = { id: '10', re: '1', text: 'Older', by: { actor: actor.id }, author: actor, createdAt: ago(15) }
  const reply2 = { id: '11', re: '1', text: 'Latest', by: { actor: actor.id }, author: actor, createdAt: ago(5) }
  const task1 = makeTask(now, '1', 'ready', { text: 'Protected task', createdAgo: 20, replies: 2, last: reply2 })
  const events = [makeEvent(now, 'message.posted', 5, reply2, 1)]

  for (const status of [401, 403]) {
    let snapshotCount = 0
    let failMessage = true
    let changeAborted = false
    const pendingChange = Promise.withResolvers()
    t.after(() => pendingChange.resolve())
    const page = await openPage(
      t,
      async (route, path) => {
        if (path === '/snapshot') {
          snapshotCount++
          return route.fulfill({ json: { tasks: [task1], events, cursor: String(10 + snapshotCount) } })
        }
        if (path === '/messages/1') {
          if (failMessage) return route.fulfill({ status, body: 'Access denied ' + status })
          return route.fulfill({ json: { message: task1.message, replies: [reply1, reply2] } })
        }
        if (path.startsWith('/changes/')) {
          await pendingChange.promise
          return route.abort()
        }
        return false
      },
      { installClock: now },
    )
    page.on('requestfailed', (req) => {
      if (new URL(req.url()).pathname.startsWith('/changes/')) changeAborted = true
    })

    await page.goto('https://dashboard.test/')
    await page.waitForSelector('#task-1')
    await page.click('button[data-view="feed"]')
    await page.waitForSelector('.event')
    await page.click('button[data-view="tasks"]')
    await page.waitForSelector('#task-1')

    await page.click('#task-1')
    await page.waitForSelector('#error:not([hidden])')
    assert.equal(await page.textContent('#error'), 'Access denied ' + status)
    assert.equal(await page.evaluate(() => document.getElementById('thread').open), false)
    assert.equal(await page.locator('#lanes .lane').count(), 0)
    assert.equal(await page.locator('#feed .event').count(), 0)
    assert.equal(await page.locator('#detail').innerHTML(), '')
    assert.equal(await page.locator('[data-filter="open"] .count').textContent(), '')
    assert.equal(await page.locator('[data-filter="closed"] .count').textContent(), '')
    assert.equal(changeAborted, true)

    failMessage = false
    await page.clock.runFor(3000)
    await page.waitForSelector('#task-1')
    assert.equal(await page.locator('#error').isVisible(), false)
    assert.equal(await page.locator('#pour').count(), 0)
    assert.ok(snapshotCount >= 2)
  }
})

test('Thread updates preserve unchanged replies and remove stale text immediately', async (t) => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString()
  const older = { id: '10', re: '1', text: 'Older reply', by: { actor: actor.id }, author: actor, createdAt: ago(25) }
  const latest = { id: '11', re: '1', text: 'Latest reply', by: { actor: actor.id }, author: actor, createdAt: ago(15) }
  const newest = {
    id: '12',
    re: '1',
    text: 'Brand new reply',
    by: { actor: actor.id },
    author: actor,
    createdAt: ago(5),
  }
  const editedOlder = { ...older, text: 'Edited older reply', editedAt: ago(4), revision: 14, version: 14 }

  let snap = 0
  let msgReads = 0
  let changeGate = Promise.withResolvers()
  let delayedRead = null

  const page = await openPage(
    t,
    async (route, path) => {
      if (path === '/snapshot') {
        snap++
        const other = makeTask(now, '9', 'ready', { text: 'Unrelated ' + snap, createdAgo: 3 })
        if (snap === 1) {
          const t1 = makeTask(now, '1', 'blocked', {
            text: 'Original title',
            createdAgo: 30,
            reason: 'Blocked initially',
            replies: 2,
            last: latest,
          })
          return route.fulfill({ json: { tasks: [t1, other], events: [], cursor: '10' } })
        }
        if (snap === 2) {
          const t1 = makeTask(now, '1', 'blocked', {
            text: 'Original title',
            createdAgo: 30,
            reason: 'Blocked initially',
            replies: 2,
            last: latest,
          })
          return route.fulfill({ json: { tasks: [t1, other], events: [], cursor: '11' } })
        }
        if (snap === 3) {
          const t1 = makeTask(now, '1', 'claimed', {
            text: 'Renamed title',
            createdAgo: 30,
            epoch: 1,
            claim: { actor: actor.id, until: ago(-30) },
            replies: 2,
            last: latest,
          })
          return route.fulfill({
            json: { tasks: [t1, other], events: [makeEvent(now, 'task.claimed', 2, t1.message, 12)], cursor: '12' },
          })
        }
        if (snap === 4) {
          const t1 = makeTask(now, '1', 'completed', {
            text: 'Finished title',
            createdAgo: 30,
            replies: 3,
            last: newest,
          })
          return route.fulfill({
            json: { tasks: [t1, other], events: [makeEvent(now, 'message.posted', 5, newest, 13)], cursor: '13' },
          })
        }
        if (snap === 5) {
          const t1 = makeTask(now, '1', 'completed', {
            text: 'Finished title',
            createdAgo: 30,
            replies: 3,
            last: newest,
          })
          return route.fulfill({
            json: {
              tasks: [t1, other],
              events: [makeEvent(now, 'message.edited', 4, editedOlder, 14)],
              cursor: '14',
            },
          })
        }
        if (snap === 6) {
          const t1 = makeTask(now, '1', 'completed', {
            text: 'Finished title',
            createdAgo: 30,
            replies: 2,
            last: newest,
          })
          return route.fulfill({
            json: {
              tasks: [t1, other],
              events: [makeEvent(now, 'message.deleted', 3, { ...editedOlder, deleted: true }, 15)],
              cursor: '15',
            },
          })
        }
        // Only the reply count reflects this deletion.
        const t1 = makeTask(now, '1', 'completed', { text: 'Finished title', createdAgo: 30, replies: 1, last: newest })
        return route.fulfill({ json: { tasks: [t1, other], events: [], cursor: '16' } })
      }
      if (path === '/messages/1') {
        msgReads++
        if (msgReads === 1) {
          const t1 = makeTask(now, '1', 'blocked', {
            text: 'Original title',
            createdAgo: 30,
            reason: 'Blocked initially',
            replies: 2,
            last: latest,
          })
          return route.fulfill({ json: { message: t1.message, replies: [older, latest] } })
        }
        const gate = delayedRead
        const res = await gate.promise
        return route.fulfill({ json: res })
      }
      if (path.startsWith('/changes/')) {
        const res = await changeGate.promise
        changeGate = Promise.withResolvers()
        return route.fulfill({ json: res })
      }
      return false
    },
    { fixedTime: now },
  )

  await page.goto('https://dashboard.test/')
  await page.waitForSelector('#task-1')
  await page.click('#task-1')
  await page.waitForFunction(() => document.querySelectorAll('.thread article').length === 2)
  assert.equal(msgReads, 1)

  const h2 = await page.locator('.thread h2').elementHandle()
  const bounds = await page.locator('#thread').boundingBox()

  changeGate.resolve({ cursor: '11', changed: true })
  await page.waitForFunction(() => document.querySelector('#task-9 .subject')?.textContent === 'Unrelated 2')
  assert.equal(msgReads, 1)

  changeGate.resolve({ cursor: '12', changed: true })
  await page.waitForFunction(() => document.querySelector('.thread h2')?.textContent === 'Renamed title')
  assert.equal(await page.locator('.thread .state').textContent(), 'Claimed')
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Latest reply', 'Older reply'])
  assert.equal(await h2.evaluate((el) => el.isConnected), true)
  assert.deepEqual(await page.locator('#thread').boundingBox(), bounds)
  assert.equal(msgReads, 1)

  delayedRead = Promise.withResolvers()
  changeGate.resolve({ cursor: '13', changed: true })
  await page.waitForFunction(() => document.querySelector('.thread h2')?.textContent === 'Finished title')
  assert.equal(await page.locator('.thread .state').textContent(), 'Completed')
  assert.equal(await page.locator('.thread h3').textContent(), '3 replies')
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), [
    'Brand new reply',
    'Latest reply',
    'Older reply',
  ])
  assert.equal(await page.locator('#pour').count(), 0)
  assert.equal(await h2.evaluate((el) => el.isConnected), true)
  assert.equal(msgReads, 2)
  const t1Snap4 = makeTask(now, '1', 'completed', { text: 'Finished title', createdAgo: 30, replies: 3, last: newest })
  delayedRead.resolve({ message: t1Snap4.message, replies: [older, latest, newest] })

  delayedRead = Promise.withResolvers()
  changeGate.resolve({ cursor: '14', changed: true })
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.thread article p')].some((p) => p.textContent === 'Edited older reply'),
  )
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), [
    'Brand new reply',
    'Latest reply',
    'Edited older reply',
  ])
  assert.equal(msgReads, 3)
  delayedRead.resolve({ message: t1Snap4.message, replies: [editedOlder, latest, newest] })

  delayedRead = Promise.withResolvers()
  changeGate.resolve({ cursor: '15', changed: true })
  await page.waitForFunction(() => document.querySelectorAll('.thread article').length === 2)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Brand new reply', 'Latest reply'])
  assert.equal(msgReads, 4)
  delayedRead.resolve({ message: t1Snap4.message, replies: [latest, newest] })
  await page.waitForFunction(() => document.querySelectorAll('.thread article').length === 2)

  changeGate.resolve({ cursor: '16', changed: true })
  await page.waitForFunction(() => document.querySelectorAll('.thread article').length === 1)
  assert.deepEqual(await page.locator('.thread article p').allTextContents(), ['Brand new reply'])
  assert.equal(msgReads, 4)
  assert.equal(await h2.evaluate((el) => el.isConnected), true)
})
