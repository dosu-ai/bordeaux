// SHIM (bordeaux): upstream is typed against TypeScript's DOM lib, where `crypto` is a `var` and so a
// property of `globalThis`. Workers' types declare it a `const`, which isn't one, though workerd has
// `globalThis.crypto` at runtime. The vendored client/ids.ts reads it there (since 0.57.1), to fall
// back where a page has no WebCrypto. This says what the runtime has.
//
// It works only when it loads before Workers' types: the first declaration of `crypto` wins, and
// skipLibCheck hides the conflict. So it never references them, tsconfig.json lists it in `files`
// (loaded ahead of `include` and `types`), and the package's entry points (src/app/index.ts,
// src/worker/index.ts) reference it first, for a deployment that typechecks them.
declare var crypto: Crypto
