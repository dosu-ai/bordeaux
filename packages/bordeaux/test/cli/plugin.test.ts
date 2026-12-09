import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The repo root is a Claude Code marketplace whose one plugin, `board`, is the root itself
// (`.claude-plugin/`). People install it with `/plugin install board@bordeaux`.
const ROOT = join(import.meta.dirname, '../../../..')
const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'))

describe('the board plugin for Claude Code', () => {
  it('installs at the version of @dosu/bordeaux, so a release reaches people who installed it', () => {
    expect(json('.claude-plugin/plugin.json').version).toBe(json('packages/bordeaux/package.json').version)
  })

  it('ships the board skill and no maintainer skill', () => {
    expect(readdirSync(join(ROOT, 'skills'))).toEqual(['board'])
    expect(json('.claude-plugin/marketplace.json').plugins).toEqual([{ name: 'board', source: './' }])
  })
})
