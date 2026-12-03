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
  const url = `${RELAY_URL}/room/${code}${asHost ? '?role=host' : ''}`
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
