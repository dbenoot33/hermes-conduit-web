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
  const url = `${gatewayBase()}${path.startsWith('/') ? path : `/${path}`}`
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
    const base = gatewayBase()
    const wsUrl = `${base.replace(/^http/, 'ws')}/api/ws`
    const ticket = await mintTicket()
    this.closedByUs = false
    // The ticket rides the subprotocol, exactly like the native client's dial.
    const protocols = ticket ? ['hermes-gateway-v1', `hermes-gateway-ticket.${ticket}`] : ['hermes-gateway-v1']
    await new Promise<void>((resolve, reject) => {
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
        reject(new Error('The gateway connection failed.'))
      }
      const onFirstMessage = (ev: MessageEvent) => {
        // The handshake's first frame is the hello result; wire() takes over after.
        cleanup()
        this.socket = socket
        this.wire(socket)
        resolve()
        void this.readFrame(String(ev.data))
      }
      const cleanup = () => {
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
        socket.removeEventListener('message', onFirstMessage)
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
      socket.addEventListener('message', onFirstMessage, { once: true })
    })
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

/** The status the app shows until the gateway answers once. */
async function currentStatus(): Promise<ConnectionStatus> {
  const base = gatewayBase()
  try {
    const info = await gatewayHttp<Record<string, unknown>>('GET', '/api/status')
    const authRequired = info.auth_required === true
    return {
      phase: authRequired ? 'signed-out' : 'open',
      url: base,
      hostLabel: new URL(base).host,
      username: typeof info.username === 'string' ? info.username : '',
      method: 'password',
      hosts: [{ url: base, method: 'password', username: typeof info.username === 'string' ? info.username : '', name: new URL(base).host }],
    }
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
    onStatus: nothing,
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
