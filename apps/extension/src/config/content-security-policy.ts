import { defaultEndpoints, networkForMode, ordPreviewPrefix } from '@saffron/chain'
import type { WxtCommand } from 'wxt'

export function extensionPagesPolicy(command: WxtCommand): string {
  // Vite injects styles and opens a WebSocket during development. A build needs fetch for
  // the bundled WASM and for servers the user can choose after installation.
  const resources =
    command === 'serve'
      ? []
      : [
          "default-src 'none'",
          "style-src 'self'",
          "font-src 'self'",
          "img-src 'self'",
          "connect-src 'self' https: http:",
        ]

  return [
    ...resources,
    "script-src 'self' 'wasm-unsafe-eval'",
    "object-src 'none'",
    "frame-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

// The inscription sandbox page: an opaque origin that runs only its own script, reaches no host,
// and frames only the built-in ord server's previews.
export function sandboxPagePolicy(mode: string): string {
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    'img-src blob:',
    `frame-src ${ordPreviewPrefix(defaultEndpoints[networkForMode(mode)].ordUrl)}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

// What the sandbox page requires of an ord preview: at least ord's own policy for HTML, which lets
// the inscription's code load and fetch only from ord. CSP covers neither WebRTC nor preconnect.
export const previewPolicy = "default-src 'self' 'unsafe-eval' 'unsafe-inline' data: blob:"
