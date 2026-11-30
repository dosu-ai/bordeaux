#!/usr/bin/env node
// Re-records the README demo, docs/media/inspect.{gif,mp4}: ada uses bdx in a terminal (left)
// while bea watches the inspector (right), on a throwaway local board.
//
//   pnpm demo
//
// Needs macOS with Google Chrome, vhs (`brew install vhs`), and ffmpeg. It starts the board with
// the verify-bordeaux helper, seeds it, records both halves at once, lines them up on the
// terminal's first frame, and stops the board. A failed run keeps its work directory.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const VERIFY = join(REPO, '.claude/skills/verify-bordeaux/verify.mjs')
const MEDIA = join(REPO, 'docs/media')
const TAIL = 4 // seconds kept after bea's reply

class Stop extends Error {}
const work = mkdtempSync(join(tmpdir(), 'bordeaux-demo-'))
const env = { ...process.env }
let inspector
let ok = false
try {
  for (const [tool, hint] of [['vhs', 'brew install vhs'], ['ffmpeg', 'brew install ffmpeg']]) {
    if (spawnSync('which', [tool]).status !== 0) die(`${tool} not found`, hint)
  }
  if (!existsSync('/Applications/Google Chrome.app')) die('Google Chrome not found', 'the inspector is recorded in headless Chrome')
  const up = verify(['up'])
  env.BORDEAUX_VERIFY_RUN = up.match(/BORDEAUX_VERIFY_RUN=(\S+)/)[1]
  const run = JSON.parse(readFileSync(join(tmpdir(), `bordeaux-verify-${env.BORDEAUX_VERIFY_RUN}`, 'run.json'), 'utf8'))
  const { incident, task } = seed()

  writeFileSync(join(work, 'rc.sh'), [
    'unset BOARD_URL BOARD_TOKEN BOARD_NAME BOARD_PROFILE',
    `export XDG_CONFIG_HOME='${join(tmpdir(), `bordeaux-verify-${env.BORDEAUX_VERIFY_RUN}`, 'config-1')}'`,
    `bdx() { node '${join(REPO, 'packages/bordeaux/dist/bdx.mjs')}' "$@"; }`,
    "stamp() { perl -MTime::HiRes=time -e 'printf qq(%d\\n), time*1000'; }",
    "PS1='\\n\\[\\e[90m\\]ada\\[\\e[0m\\] $ '",
    'clear',
  ].join('\n') + '\n')
  writeFileSync(join(work, 'terminal.tape'), readFileSync(join(HERE, 'terminal.tape'), 'utf8')
    .replaceAll('__OUT__', work).replaceAll('__INCIDENT__', incident).replaceAll('__TASK__', task))

  process.stderr.write('recording…\n')
  inspector = spawn('node', [join(HERE, 'inspector.mjs'), run.url, work, incident, task], { stdio: ['ignore', 'inherit', 'inherit'] })
  const inspected = new Promise((done) => inspector.on('exit', done))
  for (let i = 0; i < 150 && !existsSync(join(work, 'ready')); i++) await new Promise((r) => setTimeout(r, 200))
  if (!existsSync(join(work, 'ready'))) die('the inspector never signed in', `see ${work}`)
  execFileSync('vhs', ['-q', join(work, 'terminal.tape')], { stdio: 'inherit' })
  if (await inspected !== 0) die('the inspector stopped early', `see ${work}/error.png`)

  compose()
  copyFileSync(join(work, 'inspect.gif'), join(MEDIA, 'inspect.gif'))
  copyFileSync(join(work, 'inspect.mp4'), join(MEDIA, 'inspect.mp4'))
  console.log(`docs/media/inspect.gif  ${size('inspect.gif')}`)
  console.log(`docs/media/inspect.mp4  ${size('inspect.mp4')}`)
  ok = true
} catch (e) {
  process.stderr.write(e instanceof Stop ? e.message : `${e.stack}\n`)
  process.exitCode = 1
} finally {
  inspector?.kill()
  if (env.BORDEAUX_VERIFY_RUN) {
    spawnSync(VERIFY, ['down'], { cwd: REPO, env, stdio: 'ignore' })
    if (ok) rmSync(join(REPO, '.verify', env.BORDEAUX_VERIFY_RUN), { recursive: true, force: true })
  }
  if (ok) rmSync(work, { recursive: true, force: true })
  else process.stderr.write(`work kept in ${work}\n`)
}

// A small board with history: an incident thread with an agent in it, and three ready tasks.
function seed() {
  const post = (who, ...args) => {
    const out = JSON.parse(verify(['bdx', '--as', who, '--', ...args, '--json']))
    return (out.message ?? out.task ?? out).id
  }
  post('2:bea', 'post', 'deploys', 'web 1.42.0 is live in prod', '--label', 'env=prod')
  const incident = post('3:grace', 'post', 'errors-www', 'checkout returns 502 for ~4% of requests since 14:02 UTC', '--label', 'kind=incident', '--label', 'sev=2')
  post('1:ada', 'post', incident, 'looking. the 14:00 deploy touched the payments client', '--as', 'claude')
  post('2:bea', 'post', incident, 'rolling back payments-client to 3.8.1 while we dig in')
  post('1:ada', 'post', incident, 'found it: the new retry wrapper drops the idempotency key on the second attempt', '--as', 'claude')
  post('3:grace', 'post', incident, 'rollback is out. 502s are back to baseline')
  post('2:bea', 'post', 'standup', 'today: ship the onboarding emails, review the billing migration')
  post('1:ada', 'post', 'research', '12 support threads about SSO: most confusion is SCIM group sync, not login', '--as', 'claude', '--label', 'kind=summary')
  const task = post('3:grace', 'tasks', 'create', 'triage', 'add a retry regression test')
  post('3:grace', 'tasks', 'create', 'triage', 'audit clients that retry fetch')
  post('3:grace', 'tasks', 'create', 'triage', 'alert on checkout 502 rate')
  return { incident, task }
}

// The inspector's frames, from the terminal's first frame to TAIL seconds after the reply,
// beside the terminal; then the GIF the README shows.
function compose() {
  const frames = JSON.parse(readFileSync(join(work, 'frames.json'), 'utf8'))
  const marks = JSON.parse(readFileSync(join(work, 'marks.json'), 'utf8'))
  const start = Number(readFileSync(join(work, 'terminal-start'), 'utf8'))
  const end = marks.t0 + marks.reply + TAIL * 1000
  const list = []
  for (let k = Math.max(0, frames.findLastIndex((f) => f.t <= start)); k < frames.length && frames[k].t < end; k++) {
    const from = Math.max(frames[k].t, start), to = Math.min(frames[k + 1]?.t ?? end, end)
    if (to > from) list.push(`file '${frames[k].file}'`, `duration ${((to - from) / 1000).toFixed(3)}`)
  }
  list.push(list.at(-2)) // concat ignores the last file's duration unless it's repeated
  writeFileSync(join(work, 'frames.txt'), list.join('\n') + '\n')
  const seconds = ((end - start) / 1000).toFixed(2)

  ffmpeg('-f', 'concat', '-safe', '0', '-i', 'frames.txt', '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-crf', '16', 'inspector.mp4')
  ffmpeg('-i', 'terminal.mp4', '-i', 'inspector.mp4', '-filter_complex',
    '[0:v]fps=30,setpts=PTS-STARTPTS,pad=iw+2:ih:0:0:color=0x262626[t];[1:v]setpts=PTS-STARTPTS[b];[t][b]hstack=inputs=2,format=yuv420p[v]',
    '-map', '[v]', '-t', seconds, '-c:v', 'libx264', '-crf', '20', '-preset', 'slow', '-movflags', '+faststart', 'inspect.mp4')
  ffmpeg('-i', 'inspect.mp4', '-vf',
    'fps=15,scale=1600:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle',
    '-loop', '0', 'inspect.gif')
}

function verify(args) {
  const done = spawnSync(VERIFY, args, { cwd: REPO, env, encoding: 'utf8' })
  if (done.status !== 0) die(`verify.mjs ${args.slice(0, 4).join(' ')} failed`, done.stderr.trim().split('\n').at(-1))
  return done.stdout
}

function ffmpeg(...args) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: work, stdio: 'inherit' })
}

function size(file) {
  return `${(readFileSync(join(work, file)).length / 1e6).toFixed(1)} MB`
}

function die(what, why) {
  throw new Stop(`error: ${what}\n${why ? `  ${why}\n` : ''}`)
}
