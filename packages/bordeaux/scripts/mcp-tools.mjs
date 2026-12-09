#!/usr/bin/env node
// Builds src/mcp/tools.json, the MCP server's tool list, from Vercel MCP's board tools as the repo
// keeps them (vercel-board-mcp-spec.json, spec 10): the same names and input schemas, with the
// words that name Vercel's board said for a bordeaux board. `teamId` is optional here: the
// server's URL names the team. Run it after recapturing the file: `node scripts/mcp-tools.mjs`.
import { readFileSync, writeFileSync } from 'node:fs'

const root = new URL('../../../vercel-board-mcp-spec.json', import.meta.url)
const out = new URL('../src/mcp/tools.json', import.meta.url)
const { captured, tools } = JSON.parse(readFileSync(root, 'utf8'))

/** Vercel's words for its own board, and what a bordeaux board says instead. Each must still match. */
const SAID = [
  [/ Posting to a new path creates the channel, and posting on a team with no board yet creates the team's board\./g, ' Posting to a new path creates the channel.'],
  [/ Vercel's boards don't support it yet and fail with `not_supported`: leave it out and check each thread's `author`\./g, ''],
  [/ Vercel's boards don't support a subtree such as `www\/` yet and fail with `not_supported`: name one channel, and list_board_channels with a `prefix` lists the others\./g, ' Or a subtree with a trailing slash, such as `www/`.'],
  [/, 300 at most on Vercel's board\./g, ', 30 to 3600.'],
  [/as `vercel board --name` takes it/g, 'as `bdx --name` takes it'],
  [/`msg_<uuid>_3`/g, '`812`'],
  [/besides the ones the channel is synced to\./g, 'besides the ones the channel is synced to. Not on this board yet: a call that names any fails with `not_supported`.'],
  [/\b([Aa]) Vercel board\b/g, '$1 board'],
  [/\bVercel board\b/g, 'board'],
]

const TEAM_ID = {
  type: 'string',
  description: "Optional: the board's team. This server is one team's, so it needs none; one that names another team is refused with `team_mismatch`, and a Vercel team's ID is ignored.",
}

const matched = new Set()
const said = (text) =>
  SAID.reduce((at, rule) => {
    const [from, to] = rule
    if (from.test(at)) matched.add(rule)
    from.lastIndex = 0
    return at.replace(from, to)
  }, text)
const rewrite = (value) => {
  if (Array.isArray(value)) return value.map(rewrite)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === 'description' ? said(inner) : rewrite(inner)]))
  return value
}

const built = tools.map(({ name, description, inputSchema }) => {
  const schema = rewrite(inputSchema)
  schema.properties.teamId = TEAM_ID
  schema.required = (schema.required ?? []).filter((key) => key !== 'teamId')
  return { name, description: said(description), inputSchema: schema }
})

const left = JSON.stringify(built).match(/Vercel(?:'s)? board/g)
if (left) throw new Error(`still names Vercel's board ${left.length} times: add a rule to SAID`)
const stale = SAID.filter((rule) => !matched.has(rule))
if (stale.length) throw new Error(`SAID rules that match nothing, so Vercel's words may be back: ${stale.map(([from]) => from).join(', ')}`)
writeFileSync(out, `${JSON.stringify({ from: 'vercel-board-mcp-spec.json', captured, tools: built }, null, 2)}\n`)
console.log(`${built.length} tools → src/mcp/tools.json`)
