#!/usr/bin/env node
/**
 * CollaborativeIA Web — serveur de production minimal (zéro dépendance).
 * - sert le build statique out/web
 * - reverse-proxy /api/* et /auth/* vers la gateway Hermes (dont /api/ws en WebSocket)
 * Même origine partout : pas de CORS, les cookies de session passent tels quels.
 *
 *   PORT=8081 GATEWAY=http://127.0.0.1:9119 node deploy/serve.mjs
 */
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = Number(process.env.PORT ?? 8081)
const HOST = process.env.HOST ?? '0.0.0.0'
const GATEWAY = new URL(process.env.GATEWAY ?? 'http://127.0.0.1:9119')
const ROOT = process.env.WEB_ROOT ?? join(fileURLToPath(new URL('.', import.meta.url)), '..', 'out', 'web')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
}

const isProxy = url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname === '/api' || url.pathname === '/auth'

/** One proxied HTTP call: headers forwarded as-is (cookies included), body streamed. */
function proxy(req, res) {
  const requester = GATEWAY.protocol === 'https:' ? httpsRequest : httpRequest
  // L'hôte d'origine est conservé : la gateway voit l'adresse réelle du client
  // (ses redirects et ses cookies Domain-less s'y attachent), accept-encoding saute.
  const headers = { ...req.headers }
  delete headers['accept-encoding'] // on renvoie le corps tel quel, pas de re-compression
  const up = requester(
    { protocol: GATEWAY.protocol, hostname: GATEWAY.hostname, port: GATEWAY.port || (GATEWAY.protocol === 'https:' ? 443 : 80), path: req.url, method: req.method, headers },
    r => {
      res.writeHead(r.statusCode ?? 502, r.headers)
      r.pipe(res)
    },
  )
  up.on('error', e => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    end(`Gateway unreachable (${e.message}).`)
  })
  const end = (msg = '') => {
    try { res.end(msg) } catch { /* déjà fermé */ }
  }
  req.pipe(up)
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  if (isProxy(url)) return proxy(req, res)

  // statique : path normalisé, repli sur index.html (SPA)
  let file = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '')
  if (!file || file === '.') file = 'index.html'
  let full = join(ROOT, file)
  if (!full.startsWith(ROOT)) {
    res.writeHead(403); return res.end('Forbidden')
  }
  if (!existsSync(full) || statSync(full).isDirectory()) full = join(ROOT, 'index.html')
  if (!existsSync(full)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('Build absent : lancez pnpm build:web.')
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(full)] ?? 'application/octet-stream',
    'cache-control': extname(full) === '.html' ? 'no-cache' : 'public, max-age=3600',
  })
  createReadStream(full).pipe(res)
})

// WebSocket : /api/ws (et tout autre /api/*) réinjecté vers la gateway
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://x')
  if (!isProxy(url)) { socket.destroy(); return }
  const headers = { ...req.headers } // hôte d'origine conservé, comme en HTTP
  const requester = GATEWAY.protocol === 'https:' ? httpsRequest : httpRequest
  const up = requester({ protocol: GATEWAY.protocol, hostname: GATEWAY.hostname, port: GATEWAY.port || 80, path: req.url, method: req.method, headers })
  up.on('upgrade', (ures, usocket, uhead) => {
    const lines = ['HTTP/1.1 101 Switching Protocols']
    for (const [k, v] of Object.entries(ures.headers)) for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`)
    socket.write(lines.join('\r\n') + '\r\n\r\n')
    if (uhead?.length) socket.unshift(uhead)
    if (head?.length) usocket.write(head)
    usocket.pipe(socket)
    socket.pipe(usocket)
  })
  up.on('error', () => socket.destroy())
  up.end()
})

server.listen(PORT, HOST, () => {
  console.log(`CollaborativeIA Web sur http://${HOST}:${PORT} -> ${GATEWAY.origin} (statique: ${ROOT})`)
})
