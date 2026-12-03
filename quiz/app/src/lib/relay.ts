// Connection to the quiz relay Worker. The relay forwards messages between the
// host's browser and the players; it does not store quiz data.

export const RELAY_URL = 'wss://quiz-relay.cheetahsmurfs123.workers.dev'

export type RelayMessage = { type: string; from?: string; [key: string]: unknown }

export function connect(
  code: string,
  asHost: boolean,
  onMessage: (message: RelayMessage) => void,
  onClose: () => void,
): WebSocket {
  const url = `${RELAY_URL}/room/${encodeURIComponent(code)}${asHost ? '?role=host' : ''}`
  const ws = new WebSocket(url)
  ws.onmessage = (event) => {
    try {
      onMessage(JSON.parse(String(event.data)) as RelayMessage)
    } catch {
      // ignore anything that is not JSON
    }
  }
  ws.onclose = () => onClose()
  return ws
}

// Room codes avoid easily confused characters (0/O, 1/I)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function randomCode(length = 6): string {
  const bytes = new Uint32Array(length)
  crypto.getRandomValues(bytes)
  let code = ''
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length]
  return code
}

// Public room list, served by the same Worker
const RELAY_HTTP = RELAY_URL.replace(/^wss:/, 'https:')

export type PublicRoom = {
  code: string
  title: string
  players: number
  passwordProtected: boolean
  updated: number
}

export async function listRooms(): Promise<PublicRoom[]> {
  const res = await fetch(`${RELAY_HTTP}/rooms`)
  if (!res.ok) throw new Error('Could not load open rooms right now.')
  return (await res.json()) as PublicRoom[]
}

export function publishRoom(body: {
  code: string
  title: string
  players: number
  passwordProtected: boolean
}): Promise<Response | undefined> {
  return fetch(`${RELAY_HTTP}/rooms/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => undefined)
}

export function unpublishRoom(code: string): Promise<Response | undefined> {
  return fetch(`${RELAY_HTTP}/rooms/unpublish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
    keepalive: true,
  }).catch(() => undefined)
}
