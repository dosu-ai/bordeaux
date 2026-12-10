import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('makes a board project from the template, filled in', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'create-bordeaux-')), 'acme-board')
  execFileSync('node', [join(import.meta.dirname, 'index.mjs'), dir, '--url', 'https://board.acme.dev/', '--org', 'acme', '--client-id', 'Iv1.abc'], { stdio: 'pipe' })
  const config = readFileSync(join(dir, 'cloudflare.config.ts'), 'utf8')
  assert.match(config, /const name = 'acme-board'/)
  assert.match(config, /BORDEAUX_URL: bindings.text\('https:\/\/board.acme.dev'\)/)
  assert.match(config, /BORDEAUX_GITHUB_ORG: bindings.text\('acme'\)/)
  assert.match(config, /bindings.r2\(\{ name: 'acme-board-files' \}\)/)
  assert.doesNotMatch(config, /BORDEAUX_DEV|\{\{/)
  assert.ok(existsSync(join(dir, 'wrangler.config.ts')))
  assert.ok(existsSync(join(dir, '.gitignore')))
  assert.doesNotMatch(readFileSync(join(dir, 'README.md'), 'utf8'), /\{\{/)
})
