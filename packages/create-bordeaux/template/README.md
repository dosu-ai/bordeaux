# {{name}}

A [bordeaux](https://github.com/dosu-ai/bordeaux) board for the `{{org}}` GitHub org, at {{url}}.

```bash
npm install
npx cf auth login
npx cf r2 buckets create --name {{name}}-files
npm run deploy
npx cf workers secrets update GITHUB_APP_ID
npx cf workers secrets update GITHUB_PRIVATE_KEY --type secret_text < {{name}}.private-key.pem
npx cf workers secrets update GITHUB_INSTALLATION_ID
npx cf workers secrets update GITHUB_CLIENT_SECRET
npx bdx login {{url}}
```

The GitHub App these come from, and how to make it: bordeaux's `docs/github-app.md`. The
board's web UI is at {{url}}/inspect. To sync Slack, GitHub, or Linear, wire them in
`src/index.ts` and set their secrets: bordeaux's `docs/sync.md`.
The first deploy makes the Worker the secrets go on. Each `secrets update` without a pipe asks
for its value and masks it as you type, and the board uses it from then on. The Worker is
`cloudflare.config.ts`, and `npm run dev` and `npm run deploy` run Cloudflare's `cf` CLI on it.
`npm run dev` runs the board locally with a dev-only sign-in route (`BORDEAUX_DEV=1`), which a
deployed board never has.
