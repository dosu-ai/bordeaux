// SHIM (bordeaux): upstream is typed against TypeScript's DOM lib, where `crypto` is a `var` and so a
// property of `globalThis`. Workers' types declare it a `const`, which isn't one, though workerd has
// `globalThis.crypto` at runtime. The vendored client/ids.ts reads it there (since 0.57.1), to fall
// back where a page has no WebCrypto. This says what the runtime has. It must load before Workers'
// types, so unlike text-encoder.d.ts it doesn't reference them.
declare var crypto: Crypto
