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

/**
 * Relais vers un dashboard distant (HTTPS, derrière Cloudflare Access) :
 * le navigateur reste en same-origin, le serveur ajoute les en-têtes du proxy
 * (ID/secret Cloudflare Access, X-*) et garde les cookies reçus — le tout en
 * mémoire, jetable, rien n'est écrit sur disque.
 *   POST /__relay  {sid, target, method, path, headers?, body?}
 *   WS   /__relay-ws?sid=…&target=…
 */
const relays = new Map() // sid -> { target, headers, cookies: Map<string,string> }

function parseSetCookie(list) {
  const jar = new Map()
  for (const raw of Array.isArray(list) ? list : list ? [list] : []) {
    const first = String(raw).split(';')[0]
    const eq = first.indexOf('=')
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim())
  }
  return jar
}

async function relayCall(req, res) {
  let raw = ''
  for await (const chunk of req) raw += chunk
  let body
  try {
    body = JSON.parse(raw || '{}')
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end('{"error":"bad relay payload"}')
  }
  const { sid, target, method = 'GET', path = '/', headers = {}, body: inner } = body
  if (typeof target !== 'string' || !/^https?:\/\//.test(target)) {
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end('{"error":"bad target"}')
  }
  let relay = relays.get(sid)
  if (!relay || relay.target !== target.replace(/\/+$/, '')) {
    relay = { target: target.replace(/\/+$/, ''), headers: { ...headers }, cookies: new Map() }
    relays.set(sid, relay)
  } else if (headers && Object.keys(headers).length) {
    relay.headers = { ...relay.headers, ...headers }
  }
  const cookieHeader = [...relay.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  const upstream = await fetch(`${relay.target}${path}`, {
    method,
    headers: { ...relay.headers, ...(cookieHeader ? { cookie: cookieHeader } : {}), ...(inner ? { 'content-type': 'application/json' } : {}) },
    body: inner ? (typeof inner === 'string' ? inner : JSON.stringify(inner)) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  for (const [k, v] of parseSetCookie(upstream.headers.get('set-cookie'))) relay.cookies.set(k, v)
  const text = await upstream.text()
  res.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
    'x-relay-location': upstream.headers.get('location') ?? '',
    'x-relay-final': String(upstream.headers.get('location') ? new URL(upstream.headers.get('location'), relay.target).toString() : ''),
  })
  res.end(text)
}

function relayWs(req, socket, head) {
  const url = new URL(req.url ?? '/', 'http://x')
  const sid = url.searchParams.get('sid') ?? ''
  const target = url.searchParams.get('target') ?? ''
  const relay = relays.get(sid)
  if (!relay || !/^wss?:\/\//.test(target)) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const t = new URL(target)
  // Node refuse 'wss:' dans les options d'un client https (et 'ws:' pour http) :
  // on normalise, HTTPS/TLS est choisi par le module, pas par le schéma.
  const protocol = t.protocol === 'wss:' ? 'https:' : 'http:'
  const requester = protocol === 'https:' ? httpsRequest : httpRequest
  const headers = {
    ...req.headers,
    host: t.host,
    ...relay.headers,
    cookie: [...relay.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') || undefined,
  }
  const up = requester({ protocol, hostname: t.hostname, port: t.port || (protocol === 'https:' ? 443 : 80), path: t.pathname + t.search, method: req.method, headers })
  // Réponse non-upgrade (ex. redirection Cloudflare) : on échoue proprement au client.
  up.on('response', r => { r.resume(); socket.destroy() })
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
}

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
  if (url.pathname === '/__relay') return relayCall(req, res)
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
  if (url.pathname === '/__relay-ws') return relayWs(req, socket, head)
  if (!isProxy(url)) { socket.destroy(); return }
  const headers = { ...req.headers } // hôte d'origine conservé, comme en HTTP
  const requester = GATEWAY.protocol === 'https:' ? httpsRequest : httpRequest
  const up = requester({ protocol: GATEWAY.protocol, hostname: GATEWAY.hostname, port: GATEWAY.port || 80, path: req.url, method: req.method, headers })
  // Réponse non-upgrade (403 sans ticket, 302…) : on ferme proprement au client
  // au lieu de laisser la poignée de main suspendue jusqu'au timeout.
  up.on('response', r => { r.resume(); socket.destroy() })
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
