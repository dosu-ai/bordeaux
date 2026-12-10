// Local development, conformance, and load runs (`cf dev`). A deployment's own config comes from
// the template, and the tests' from test/wrangler.jsonc (spec 08, "Tools").
//
//   pnpm dev           # a self-hosted board at http://127.0.0.1:8790
//   pnpm dev:hosted    # hosted mode (spec 09): every team at a subdomain of the hub, here
//                      # http://<login>.board.localhost:8787; `POST /__dev/team` makes one
import { bindings, defineConfig, exports } from 'cf/config'

export default defineConfig(({ mode }) => {
  const hosted = mode === 'hosted'
  const name = hosted ? 'bordeaux-hosted-dev' : 'bordeaux-dev'
  const object = (exportName: string) => bindings.durableObject({ worker: name, exportName })
  const sqlite = exports.durableObject({ storage: 'sqlite' })
  // Hosted mode serves every team from the hub's URL; self-hosted, one board from its own.
  const urls = hosted
    ? { BORDEAUX_HOSTED_URL: bindings.text('http://board.localhost:8787') }
    : { BORDEAUX_URL: bindings.text('http://127.0.0.1:8790'), BORDEAUX_GITHUB_ORG: bindings.text('') }
  return {
    worker: {
      name,
      compatibilityDate: '2026-08-01',
      compatibilityFlags: ['nodejs_compat'],
      entrypoint: 'src/worker/index.ts',
      // Upstream's prebuilt inspector page, served at /inspect by the Worker (never straight from
      // assets). Its directory is in wrangler.config.ts.
      assets: { runWorkerFirst: true },
      env: {
        BOARD: object('BoardDO'),
        DIRECTORY: object('DirectoryDO'),
        TAIL: object('TailDO'),
        // The team registry, which only hosted mode reads; the Worker exports it either way.
        REGISTRY: object('RegistryDO'),
        ASSETS: bindings.assets(),
        // This version's ID and upload time: a board's Durable Object reloads when a newer one
        // calls it, so a deploy reaches a board a client keeps busy (spec 08, "Deploys").
        CF_VERSION_METADATA: bindings.versionMetadata(),
        FILES: bindings.r2({ name: 'bordeaux-files' }),
        BORDEAUX_DEV: bindings.text('1'),
        ...urls,
      },
      exports: { BoardDO: sqlite, DirectoryDO: sqlite, TailDO: sqlite, RegistryDO: sqlite },
    },
  }
})
