import { builtinModules } from 'node:module'

/**
 * Bundles the Worker's npm dependencies once per run, before the tests start. Each test file gets
 * its own workerd isolate, which imports the whole Worker: without this, Vite serves every file of
 * every dependency to every one of them. `src/` is still loaded a file at a time, and each test
 * file still has its own isolate and storage.
 *
 * A dependency missing here still works, only slower. Node's built-ins are workerd's to provide.
 */
export const prebundle = {
  optimizer: {
    ssr: {
      enabled: true,
      include: [
        '@chat-adapter/github',
        '@chat-adapter/linear',
        '@chat-adapter/slack',
        '@vercel/board',
        '@vercel/board/access',
        '@vercel/board/sync',
        '@vercel/board/sync-chat-sdk',
        '@vercel/board/sync-github',
        '@vercel/board/sync-linear',
        '@vercel/board/sync-slack',
        'chat',
        'jose',
        'zod',
      ],
      exclude: builtinModules.flatMap((name) => [name, `node:${name}`]),
    },
  },
}
