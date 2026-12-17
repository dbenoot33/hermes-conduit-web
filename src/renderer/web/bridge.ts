/**
 * The web app's `window.conduit`: the same bridge shape the preload gives the
 * real desktop app (src/preload/index.ts), but answered over HTTP/WebSocket
 * directly against a real Hermes gateway, in the browser.
 *
 * Design (minimum changes to the existing renderer):
 * - `rpcOutcome` and `httpOutcome` become real `fetch`/WebSocket calls to the
 *   gateway URL that `?host=` names (default: same origin).
 * - Everything else keeps the demo bridge's stance: a listener that never
 *   fires, a call that resolves to nothing (the computer's own features:
 *   updates, hotkeys, windows, tray, pets, sign-in window do not exist in a
 *   browser tab).
 * - `status` reports an open connection as soon as the gateway answers.
 *
 * The gateway's WebSocket is dialed like the native client does: the ticket
 * arrives in `Sec-WebSocket-Protocol` as `hermes-gateway-ticket.<ticket>`
 * (proved against a live gateway: 101 Switching Protocols).
 */
import type {
  ConduitApi,
  ConnectionStatus,
  GatewayEventMessage,
  RpcOutcome,
} from '../../shared/ipc'
import type { UpdateState } from '../../shared/updates'

/** The gateway's address: `?host=` on the page, else this origin. */
function gatewayBase(): string {
  const q = new URLSearchParams(globalThis.location?.search ?? '')
  const host = q.get('host')
  if (host) return host.replace(/\/+$/, '')
  return globalThis.location?.origin ?? ''
}

const prefersDark = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches

function listeners<T>() {
  const set = new Set<(value: T) => void>()
  return {
    add(listener: (value: T) => void) {
      set.add(listener)
      return () => void set.delete(listener)
    },
    emit(value: T) {
      for (const listener of [...set]) {
        try {
          listener(value)
        } catch (e) {
          console.error(e)
        }
      }
    },
  }
}

const nothing = () => () => {}

/** The pretend update state Settings shows in the web build (no updater here). */
function webUpdateState(): UpdateState {
  return { current: 'web', off: null, auto: false, phase: 'none', checkedAt: Date.now() }
}

/** One HTTP call against the gateway, carrying credentials if the browser has them. */
async function gatewayHttp<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<T> {
  const base = target()
  const pathPart = path.startsWith('/') ? path : `/${path}`
  if (isCross(base)) {
    // 1) Tentative DIRECTE avec les cookies de ce navigateur : après une connexion
    //    faite dans l'onglet du tableau de bord, la session voyage toute seule.
    try {
      const direct = await fetch(`${base.replace(/\/+$/, '')}${pathPart}`, {
        method,
        credentials: 'include',
        redirect: 'manual',
        headers: { Accept: 'application/json, text/html;q=0.8', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (direct.type !== 'opaqueredirect' && direct.status > 0) {
        const type = direct.headers.get('content-type') ?? ''
        const text = await direct.text()
        if (direct.ok) return (type.includes('json') ? JSON.parse(text) : text) as T
        if (type.includes('html')) return text as T
        const error = new Error(
          direct.status === 401 || direct.status === 403
            ? 'The dashboard refused the connection (sign-in or proxy credentials).'
            : `Gateway refused (${direct.status}). ${text.slice(0, 200)}`,
        ) as Error & { code?: number }
        error.code = direct.status
        throw error
      }
      // Redirection non lisible (non connecté) : on retombe sur le relais ci-dessous.
    } catch (e) {
      // Réseau bloqué (Private Network Access, page d'identité tierce) : relais.
      if (!(e instanceof TypeError) && !(e instanceof Error && e.name === 'TimeoutError')) throw e
    }
    return relayHttp<T>(base, method, pathPart, body, timeoutMs)
  }
  // Même origine que la page : chemins relatifs (le proxy).
  const url = pathPart
  const init: RequestInit = {
    method,
    credentials: 'include',
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  }
  const res = await fetch(url, init)
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const error = new Error(
      res.status === 401 || res.status === 403
        ? 'Not signed in to this gateway.'
        : `Gateway refused (${res.status}). ${text.slice(0, 200)}`,
    ) as Error & { code?: number }
    error.code = res.status
    throw error
  }
  const type = res.headers.get('content-type') ?? ''
  return (type.includes('json') ? res.json() : res.text()) as Promise<T>
}

/** Le dashboard choisi à la connexion : la cible réelle des appels, du socket et du status. */
let activeBase: string | null = null
/** La cible courante : l'adresse choisie, sinon l'origine de la page (le proxy). */
function target(): string {
  return activeBase ?? gatewayBase()
}
/** Cible hors de cette page → on passe par le relais du serveur (même origine, sans CORS/PNA). */
function isCross(base: string): boolean {
  return base !== gatewayBase() && /^https?:\/\//.test(base)
}
/** Identifiant de session du relais (le serveur garde en mémoire en-têtes + cookies). */
const relaySid = globalThis.crypto?.randomUUID?.() ?? String(Date.now())
/** En-têtes du proxy (ID/secret Cloudflare Access…) saisis au sign-in, envoyés à chaque relais. */
let proxyHeaders: Record<string, string> = {}

/** Appel via le relais du serveur pour toute cible hors origine. */
async function relayHttp<T>(base: string, method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  const res = await fetch('/__relay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sid: relaySid, target: base.replace(/\/+$/, ''), method, path, headers: proxyHeaders, body: body ?? undefined }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const type = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (!res.ok) {
    // Une page HTML (portail Cloudflare, 3xx de connexion) = matière pour la
    // détection de portail du probe, pas une erreur : on la rend telle quelle.
    if (type.includes('html')) return text as T
    const error = new Error(
      res.status === 401 || res.status === 403
        ? 'The dashboard refused the connection (sign-in or proxy credentials).'
        : `Gateway refused (${res.status}). ${text.slice(0, 200)}`,
    ) as Error & { code?: number }
    error.code = res.status
    throw error
  }
  return (type.includes('json') ? JSON.parse(text) : text) as T
}

/** The gateway's single-use WebSocket ticket (POST /api/auth/ws-ticket). */
async function mintTicket(): Promise<string | null> {
  try {
    const out = await gatewayHttp<{ ticket?: unknown }>('POST', '/api/auth/ws-ticket')
    return typeof out.ticket === 'string' && out.ticket ? out.ticket : null
  } catch {
    // An ungated gateway needs no ticket: the dial itself will say.
    return null
  }
}

/** Un dashboard « open » imprime son session token dans sa page (`__HERMES_SESSION_TOKEN__`). */
async function scrapeOpenToken(_base: string): Promise<string | null> {
  try {
    const html = await gatewayHttp<string>('GET', '/')
    return /__HERMES_SESSION_TOKEN__\s*=\s*["']([^"']+)["']/.exec(html)?.[1] ?? null
  } catch {
    return null
  }
}

/** The address typed at sign-in, relative-ized when it names this page's own proxy. */
function asPageUrl(address: string): string {
  const raw = address.trim().replace(/\/+$/, '')
  // Sans schéma : HTTP pour une adresse locale, HTTPS pour le reste (CF sert en HTTPS —
  // évite son 301 de redirection).
  const withScheme = /^https?:\/\//i.test(raw)
    ? raw
    : /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(raw)
      ? `http://${raw}`
      : `https://${raw}`
  // Un http:// public devient https:// (Cloudflare redirige : la redirection casse
  // la lecture des réponses en navigation directe).
  const upgraded = withScheme.replace(/^http:\/\//i, m =>
    /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(new URL(withScheme).hostname) ? m : 'https://')
  try {
    const target = new URL(upgraded)
    const here = new URL(gatewayBase())
    // Same host and port as this page (or as the gateway behind it): talk through the proxy.
    if (target.host === here.host || target.host === '127.0.0.1:9119' || target.host === 'localhost:9119') {
      return gatewayBase()
    }
    // La gateway sur l'hôte de cette page, port 9119 : c'est elle derrière le proxy
    // (même site => le cookie de session lui porte, sans Cloudflare devant).
    if (target.hostname === here.hostname && target.port === '9119') {
      return gatewayBase()
    }
    return upgraded
  } catch {
    return gatewayBase()
  }
}

/** The methods a gateway offers, read from discovery + status (the desktop's rule, trimmed). */
function signInMethods(status: Record<string, unknown>, meta: Record<string, unknown> | null): string[] {
  const flows = (Array.isArray(meta?.auth_flows) ? meta.auth_flows : status.auth_flows) as unknown
  const native = Array.isArray(flows) && flows.includes('native_pkce')
  const discovered = Array.isArray(meta?.providers) ? meta.providers : null
  if (status.auth_required === false || (status.auth_required !== true && !native && !discovered?.length)) return ['open']
  const providers = (Array.isArray(status.auth_providers) ? status.auth_providers : []) as unknown[]
  const passwordDeclared = discovered?.some(p => p && typeof p === 'object' && 'supports_password' in p)
  const password =
    discovered?.some(p => p && typeof p === 'object' && (p as { supports_password?: unknown }).supports_password === true) ||
    (!passwordDeclared && providers.includes('basic'))
  const methods: string[] = []
  if (native) methods.push('oidc')
  if (password) methods.push('password')
  const token = (status.auth_providers as unknown[] | undefined)?.includes('session-token')
  if (token) methods.push('token')
  return methods
}

/** Probe a dashboard address: discovery then status, exactly what the onboarding asks. */
async function probeHost(address: string, headers?: Record<string, string>): Promise<unknown> {
  const base = asPageUrl(address).replace(/\/+$/, '')
  activeBase = base // la cible choisie suit le probe : status et socket iront y même après
  if (headers && Object.keys(headers).length) proxyHeaders = headers // ID/secret proxy : au relais
  const fail = (error: string) => ({ ok: false, error })
  try {
    const meta = await gatewayHttp<Record<string, unknown> | string>('GET', proxyPath(base, '/api/auth/providers'))
    let status: Record<string, unknown> | string
    try {
      status = await gatewayHttp<Record<string, unknown> | string>('GET', proxyPath(base, '/api/status'))
    } catch {
      // A native-enabled edge may deny anonymous status; discovery already answered.
      status = { auth_required: true }
    }
    // Une page HTML là où du JSON doit venir = un portail de connexion devant le
    // dashboard (Cloudflare Access et compagnie) : on propose l'ouverture de sa page.
    const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
    if (!isObj(meta) || !isObj(status)) {
      return { ok: true, url: base, methods: ['browser'] }
    }
    const methods = signInMethods(status, meta)
    if (!methods.length) return fail('This dashboard has no sign-in method supported by Conduit.')
    return { ok: true, url: base, methods, version: typeof status.version === 'string' ? status.version : undefined }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

/** Absolute base for a probe against another origin (same-origin paths otherwise). */
function proxyPath(base: string, path: string): string {
  if (base === gatewayBase()) return path
  return `${base}${path}`
}

/** Sign in: the password lands as the gateway's own session cookie on this origin. */
async function signIn(request: {
  url: string
  method: string
  username?: string
  password?: string
  token?: string
  headers?: Record<string, string>
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const base = asPageUrl(request.url).replace(/\/+$/, '')
  activeBase = base // la cible choisie : appels, status et socket visent ce dashboard
  if (request.headers && Object.keys(request.headers).length) proxyHeaders = request.headers
  try {
    if (request.method === 'browser') {
      // Portail devant le dashboard (Cloudflare Access) : on ouvre sa page dans un
      // nouvel onglet, l'identité s'y pose en cookie, puis on surveille d'ici :
      // dès que le probe devient réel (session trouvée), on entre tout seul.
      const loginUrl = `${base.replace(/\/+$/, '')}/`
      globalThis.open?.(loginUrl, '_blank', 'noopener')
      void (async () => {
        // Deux minutes de patience : le temps d'une connexion Cloudflare (OTP, choix
        // du compte) dans l'onglet ouvert, puis la page entre d'elle-même.
        for (let i = 0; i < 48; i++) {
          await new Promise(r => setTimeout(r, 2_500))
          try {
            const p = (await probeHost(request.url, proxyHeaders)) as { ok?: boolean; methods?: string[] }
            if (p && p.ok && Array.isArray(p.methods) && !p.methods.includes('browser')) {
              if (p.methods.includes('open')) {
                signedIn = true
                await socket.connect().catch(() => {})
                await emitStatus() // phase open : l'écran de connexion se retire seul
              }
              return // méthodes réelles affichées par l'écran au prochain geste
            }
          } catch {
            /* portail encore en place : on retente */
          }
        }
      })()
      return { ok: false, error: 'Sign in on the dashboard page that just opened — this page joins by itself once the session is there.' }
    }
    if (request.method === 'open') {
      // « Ce tableau de bord ne demande pas de connexion » : rien à saisir, la session est ouverte.
      signedIn = true
      void socket.connect().catch(() => {})
      return { ok: true }
    }
    if (request.method === 'password') {
      const payload = { provider: 'basic', username: request.username ?? '', password: request.password ?? '' }
      if (isCross(base)) {
        // Cible hors origine : le login passe par le relais (le cookie de session
        // reste côté serveur et repart avec chaque appel suivant).
        await relayHttp<unknown>(base, 'POST', '/auth/password-login', payload)
      } else {
        const res = await fetch(proxyPath(base, '/auth/password-login'), {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload),
        })
        if (!res.ok) {
          const detail = await res.text().catch(() => '')
          return { ok: false, error: res.status === 401 ? 'That user name and password didn’t work.' : `Sign-in failed. ${detail.slice(0, 160)}` }
        }
      }
      signedIn = true
      void socket.connect().catch(() => {})
      return { ok: true }
    }
    if (request.method === 'token') {
      token = (request.token ?? '').trim()
      if (!token) return { ok: false, error: 'Paste the dashboard’s session token.' }
      signedIn = true
      void socket.connect().catch(() => {})
      return { ok: true }
    }
    return { ok: false, error: 'This sign-in method isn’t available in the web build yet.' }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Whether a password sign-in happened in this tab (the cookie is the proof the app reads back). */
let signedIn = false
/** A session-token sign-in: sent with every call and on the socket's query. */
let token: string | null = null

type Frame =
  | { id: number; result?: unknown; error?: { message?: string; code?: number } }
  | { method: string; params?: Record<string, unknown> }

/** The gateway's JSON-RPC over WebSocket: one in-flight request per id. */
class GatewaySocket {
  private socket: WebSocket | null = null
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private readonly eventListeners = new Set<(value: GatewayEventMessage) => void>()
  private dialing: Promise<void> | null = null
  private closedByUs = false

  connect(): Promise<void> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) return Promise.resolve()
    this.dialing ??= this.dial().finally(() => {
      this.dialing = null
    })
    return this.dialing
  }

  private async dial(): Promise<void> {
    const base = target()
    const cross = isCross(base)
    // Cible : en priorité DIRECT depuis cette page (même-site : le cookie de session
    // porte sur la poignée de main du WebSocket) ; repli sur le relais serveur.
    const directWs = `${base.replace(/^http/, 'ws')}/api/ws`
    const relayWs = `${gatewayBase().replace(/^http/, 'ws')}/__relay-ws?sid=${encodeURIComponent(relaySid)}&target=${encodeURIComponent(directWs)}`
    const mkWsUrl = (viaRelay: boolean) => {
      const u = cross ? (viaRelay ? relayWs : directWs) : directWs
      return token ? `${u}${u.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : u
    }
    const ticket = token ? null : await mintTicket()
    this.closedByUs = false
    // The ticket rides the subprotocol, exactly like the native client's dial.
    // Un dashboard sans connexion (méthode open) n'a pas de ticket : on tente nu,
    // et si le gateway y veut un token, on lit celui qu'il imprime dans sa page.
    if (!ticket && !token && signedIn) {
      const open = await scrapeOpenToken(base)
      if (open) {
        token = open // mkWsUrl l'ajoutera en query sur chaque tentative
      }
    }
    const protocols = ticket ? ['hermes-gateway-v1', `hermes-gateway-ticket.${ticket}`] : ['hermes-gateway-v1']
    const attempt = (wsUrl: string, viaRelayLabel: string) => new Promise<void>((resolve, reject) => {
      let socket: WebSocket
      try {
        socket = new WebSocket(wsUrl, protocols)
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      const onOpen = () => {
        cleanup()
        this.socket = socket
        this.wire(socket)
        resolve()
      }
      const onError = () => {
        cleanup()
        reject(new Error(`The gateway connection failed (${new URL(wsUrl).host}${viaRelayLabel} attempt).`))
      }
      const onFirstMessage = (ev: MessageEvent) => {
        // The handshake's first frame is the hello result; wire() takes over after.
        cleanup()
        this.socket = socket
        this.wire(socket)
        resolve()
        void this.readFrame(String(ev.data))
      }
      const onCloseBeforeOpen = (ev: CloseEvent) => {
        cleanup()
        reject(new Error(`The gateway closed the handshake (code ${ev.code}) on ${new URL(wsUrl).host}${viaRelayLabel}.`))
      }
      const cleanup = () => {
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
        socket.removeEventListener('message', onFirstMessage)
        socket.removeEventListener('close', onCloseBeforeOpen)
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
      socket.addEventListener('close', onCloseBeforeOpen, { once: true })
      socket.addEventListener('message', onFirstMessage, { once: true })
    })
    try {
      await attempt(mkWsUrl(false), ' direct')
    } catch (e) {
      if (!cross) throw e
      await attempt(mkWsUrl(true), ' via relay')
    }
  }

  private wire(socket: WebSocket): void {
    socket.addEventListener('message', ev => void this.readFrame(String(ev.data)))
    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = null
      const error = new Error('The gateway connection closed.')
      for (const [, pending] of this.pending) pending.reject(error)
      this.pending.clear()
      if (!this.closedByUs) setTimeout(() => void this.connect().catch(() => {}), 1_000)
    })
    socket.addEventListener('error', () => {
      /* close follows */
    })
  }

  private async readFrame(raw: string): Promise<void> {
    let frame: Frame
    try {
      frame = JSON.parse(raw) as Frame
    } catch {
      return
    }
    if ('id' in frame && frame.id !== undefined) {
      const pending = this.pending.get(frame.id)
      if (!pending) return
      this.pending.delete(frame.id)
      if (frame.error) pending.reject(Object.assign(new Error(frame.error.message ?? 'Gateway error.'), { code: frame.error.code }))
      else pending.resolve(frame.result)
      return
    }
    if ('method' in frame && frame.method) {
      // A gateway event: the app reads them through onEvent.
      const message = { method: frame.method, params: frame.params } as unknown as GatewayEventMessage
      for (const listener of [...this.eventListeners]) {
        try {
          listener(message)
        } catch (e) {
          console.error(e)
        }
      }
    }
  }

  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    await this.connect()
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('The gateway connection is not open.')
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return await new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: v => resolve(v as T), reject })
      socket.send(payload)
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`The gateway did not answer ${method}.`))
      }, 30_000)
      void timer
    })
  }

  onEvent(listener: (value: GatewayEventMessage) => void): () => void {
    this.eventListeners.add(listener)
    return () => void this.eventListeners.delete(listener)
  }

  close(): void {
    this.closedByUs = true
    this.socket?.close()
    this.socket = null
  }
}

const socket = new GatewaySocket()

/** Écouteurs de statut : l'app les abonne (App.tsx) et c'est eux qui font passer signed-out -> open. */
const statusListeners = new Set<(value: ConnectionStatus) => void>()

/** Recalcule la statut et la pousse : après un sign-in, un sign-out, l'ouverture/la fermeture du socket. */
async function emitStatus(): Promise<void> {
  const status = await currentStatus()
  for (const listener of [...statusListeners]) {
    try {
      listener(status)
    } catch (e) {
      console.error(e)
    }
  }
}

/** The status the app shows until the gateway answers once. */
async function currentStatus(): Promise<ConnectionStatus> {
  const base = target()
  /** A session valid at the gateway (cookie or token) is the oracle: the ticket mints. */
  try {
    const ticket = await mintTicket()
    if (ticket || signedIn) {
      const here = new URL(base)
      return {
        phase: 'open',
        url: base,
        hostLabel: here.host,
        username: '',
        method: token ? 'token' : signedIn && !ticket ? 'open' : 'password',
        hosts: [{ url: base, method: (token ? 'token' : 'password') as 'password', username: '', name: here.host }],
      }
    }
  } catch {
    /* fall through to signed-out */
  }
  try {
    const info = await gatewayHttp<Record<string, unknown>>('GET', '/api/status')
    const here = new URL(base)
    if (signedIn || info.auth_required === false) {
      return {
        phase: 'open',
        url: base,
        hostLabel: here.host,
        username: '',
        method: 'open',
        hosts: [{ url: base, method: 'open' as 'password', username: '', name: here.host }],
      }
    }
    return { phase: 'signed-out', url: base, hostLabel: here.host, username: '', method: 'password', hosts: [] }
  } catch {
    return { phase: 'signed-out', url: base, hostLabel: new URL(base).host, username: '', method: 'password', hosts: [] }
  }
}

export function createWebBridge(): ConduitApi {
  const events = listeners<GatewayEventMessage>()
  socket.onEvent(event => events.emit(event))

  const outcome = async <T>(run: () => Promise<T>): Promise<RpcOutcome<T>> => {
    try {
      return { ok: true, result: await run() }
    } catch (e) {
      const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: number }).code : undefined
      return { ok: false, error: e instanceof Error ? e.message : String(e), code }
    }
  }

  const answered: Partial<ConduitApi> = {
    platform: /Mac/i.test(navigator.platform)
      ? 'darwin'
      : /Win/i.test(navigator.platform)
        ? 'win32'
        : 'linux',
    language: { choice: 'system', resolved: (navigator.language ?? 'en').startsWith('fr') ? 'fr' : 'en' },
    theme: prefersDark() ? 'dark' : 'light',
    appIcon: prefersDark() ? 'dark' : 'light',
    updates: {
      state: async () => webUpdateState(),
      onState: nothing,
      check: async () => webUpdateState(),
      download: async () => {},
      install: () => {},
      setAuto: async () => webUpdateState(),
    },
    status: () => currentStatus(),
    probe: (address: string, headers?: Record<string, string>) => probeHost(address, headers) as Promise<never>,
    signIn: request =>
      (async () => {
        const result = (await signIn(request as never)) as { ok: true } | { ok: false; error: string }
        if (result.ok) await emitStatus() // signed-out -> open : sans ce signal l'écran reste bloqué
        return result
      })() as Promise<never>,
    cancelSignIn: async () => {},
    signOut: async () => {
      signedIn = false
      token = null
      socket.close()
      void emitStatus()
    },
    onStatus: listener => {
      statusListeners.add(listener)
      return () => void statusListeners.delete(listener)
    },
    onEvent: listener => socket.onEvent(listener),
    keptHosts: async () => [],
    onKeptHosts: nothing,
    requests: async () => [],
    onRequests: nothing,
    deviceReports: async () => ({ reports: [], offered: [] }),
    chatWindows: async () => [],
    screenWindows: async () => [],
    naturalScroll: async () => false,
    hotkey: async () => ({ accelerator: null, registered: false }),
    hostIsThisComputer: async () => false,
    studioOn: async () => false,
    setStudioOn: async () => false,
    workbenchOn: async () => false,
    setWorkbenchOn: async () => false,
    onWorkbenchChanged: nothing,
    rpcOutcome: (method, params) => outcome(() => socket.request(method, params ?? {})),
    httpOutcome: (method, path, body, timeoutMs) =>
      outcome(() => gatewayHttp(method, path, body, timeoutMs)),
    keptRpc: () => Promise.resolve({ ok: false, error: 'Not in the web build.', code: 404 }),
    keptHttp: () => Promise.resolve({ ok: false, error: 'Not in the web build.', code: 404 }),
    copyText: text => void navigator.clipboard?.writeText(text).catch(() => {}),
  }

  return stubbed(answered) as ConduitApi
}

/**
 * The members the web build doesn't answer: `onX` returns an unsubscribe, a
 * call resolves to nothing, and a group (`wake`, `window`) is another such
 * object. Same stance as the demo bridge: the screens draw over an app with
 * nothing set locally.
 */
function stubbed(answered: object, path = ''): unknown {
  return new Proxy(answered, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop in target) return (target as Record<string, unknown>)[prop]
      if (prop === 'then' || prop === 'toJSON') return undefined
      const name = path ? `${path}.${prop}` : prop
      const fn = (..._args: unknown[]) =>
        /^on[A-Z]/.test(prop) ? () => {} : Promise.resolve(null)
      return new Proxy(fn, {
        get: (_t, inner) =>
          typeof inner === 'string' ? (stubbed({}, name) as Record<string, unknown>)[inner] : undefined,
      })
    },
  })
}
