// WebTorrent runs in a window, where the real package uses Chromium's `fetch`. That one
// follows the rules for websites (CORS), so it can't read responses from most HTTP
// trackers, web seeds and routers.
export { default, default as fetch, Blob, File, FormData, Headers, Request, Response } from 'node-fetch'

export const { AbortController, AbortSignal } = globalThis
