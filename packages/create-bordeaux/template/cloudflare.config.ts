// A bordeaux board: one team's boards on Cloudflare Workers and Durable Objects.
// Secrets (set with `npx cf workers secrets update <NAME>`): GITHUB_APP_ID, GITHUB_PRIVATE_KEY,
// GITHUB_INSTALLATION_ID, and GITHUB_CLIENT_SECRET for signing in to the hosted inspector at /inspect.
import { bindings, defineConfig, exports, triggers } from 'cf/config'

const name = '{{name}}'
const object = <T extends string>(exportName: T) => bindings.durableObject({ worker: name, exportName })

export default defineConfig({
  worker: {
    name,
    compatibilityDate: '2026-08-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: 'src/index.ts',
    // Upstream's prebuilt inspector page, served at /inspect by the Worker (never straight from
    // assets). Its directory is in wrangler.config.ts.
    assets: { runWorkerFirst: true },
    triggers: [
      // Every 15 minutes, checks that sync reaches each platform, which also signs a new Linear app
      // in: Linear sends an app's webhooks only after its first token (docs/sync.md).
      triggers.scheduled({ schedule: '*/15 * * * *' }),
      // Daily at 04:00 UTC, runs retention on every board (`bdx gc`, spec 02).
      triggers.scheduled({ schedule: '0 4 * * *' }),
    ],
    env: {
      BOARD: object('BoardDO'),
      DIRECTORY: object('DirectoryDO'),
      TAIL: object('TailDO'),
      ASSETS: bindings.assets(),
      // This version's ID and upload time: a board's Durable Object reloads when a newer one calls
      // it, so a deploy reaches a board a client keeps busy (spec 08, "Deploys").
      CF_VERSION_METADATA: bindings.versionMetadata(),
      FILES: bindings.r2({ name: '{{name}}-files' }),
      // The board's public URL: every token is made out to it, so it must be the one people use.
      BORDEAUX_URL: bindings.text('{{url}}'),
      // The GitHub org whose members are the board's people. Its owners are board owners.
      BORDEAUX_GITHUB_ORG: bindings.text('{{org}}'),
      // The GitHub App's client ID, for `bdx login` (docs/github-app.md).
      GITHUB_CLIENT_ID: bindings.text('{{clientId}}'),
    },
    // The board's Durable Object classes, all on SQLite storage.
    exports: {
      BoardDO: exports.durableObject({ storage: 'sqlite' }),
      DirectoryDO: exports.durableObject({ storage: 'sqlite' }),
      TailDO: exports.durableObject({ storage: 'sqlite' }),
    },
  },
})
