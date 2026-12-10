// Build settings for `cf build` and `cf deploy`, which build this Worker with Wrangler's bundler.
// The Worker itself is in cloudflare.config.ts.
import { defineWranglerConfig } from 'wrangler/experimental-config'

export default defineWranglerConfig({
  // `cf` writes the Worker's types to .cloudflare/types; tsc uses @cloudflare/workers-types.
  types: { generate: false },
  // Upstream's Slack, GitHub, and Linear sync import Vercel Connect even when given their own
  // adapter: bordeaux's stand-in is never called (spec 06, Q7).
  alias: { '@vercel/connect/chat': '@dosu/bordeaux/connect-chat' },
  // Upstream's prebuilt inspector page, which the Worker serves at /inspect.
  assetsDirectory: './node_modules/@vercel/board/dist/inspect',
})
