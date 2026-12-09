import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The repo root is a Claude Code marketplace whose one plugin, `board`, is the root itself
// (`.claude-plugin/`). People install it with `/plugin install board@bordeaux`.
const ROOT = join(import.meta.dirname, '../../../..')
const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'))

describe('a release (docs/release.md)', () => {
  it('ships one version: both packages, the template’s dependency, and the Claude Code plugin', () => {
    const version = json('packages/bordeaux/package.json').version
    expect(json('packages/create-bordeaux/package.json').version).toBe(version)
    expect(json('packages/create-bordeaux/template/package.json').dependencies['@dosu/bordeaux']).toBe(`^${version}`)
    expect(json('.claude-plugin/plugin.json').version).toBe(version)
  })
})

describe('the board plugin for Claude Code', () => {
  it('ships the board skill and nothing else Claude Code would load', () => {
    expect(json('.claude-plugin/marketplace.json').plugins).toEqual([{ name: 'board', source: './' }])
    expect(readdirSync(join(ROOT, 'skills')).filter((name) => !name.startsWith('.'))).toEqual(['board'])
    // The plugin is the repo root: any of these there would load in every install.
    const root = readdirSync(ROOT)
    for (const component of ['.mcp.json', '.lsp.json', 'hooks', 'commands', 'agents', 'bin', 'output-styles', 'monitors', 'SKILL.md']) expect(root, component).not.toContain(component)
  })
})
