// SHIM (bordeaux): upstream is typed against TypeScript's DOM lib, which has `XMLHttpRequest`.
// Workers' types don't, and workerd has none at runtime. The vendored client/client.ts (since
// 0.71.0) sends a direct upload's bytes with one in a browser that asked how far they are, and
// checks `typeof XMLHttpRequest` first, so in a Worker or in Node it takes `fetch` as before.
// This declares only what that code reads.
interface XMLHttpRequestUpload {
  onprogress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null
}
interface XMLHttpRequest {
  readonly upload: XMLHttpRequestUpload
  readonly status: number
  readonly statusText: string
  readonly responseText: string
  onload: (() => void) | null
  onerror: (() => void) | null
  onabort: (() => void) | null
  onloadend: (() => void) | null
  open(method: string, url: string): void
  setRequestHeader(name: string, value: string): void
  send(body?: Blob | Uint8Array | null): void
  abort(): void
}
declare var XMLHttpRequest: { prototype: XMLHttpRequest; new (): XMLHttpRequest }
