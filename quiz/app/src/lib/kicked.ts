// Rooms this browser was removed from. An entry lasts one hour, then it is cleared.
const KEY = 'xquizit.kicked.v1'
const HOUR_MS = 60 * 60 * 1000

type Kicked = Record<string, number> // room code -> when the kick happened

function read(): Kicked {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return value && typeof value === 'object' ? (value as Kicked) : {}
  } catch {
    return {}
  }
}

function write(value: Kicked) {
  try {
    localStorage.setItem(KEY, JSON.stringify(value))
  } catch {
    // storage is full or blocked: the relay still refuses the rejoin
  }
}

export function clearExpiredKicks(now = Date.now()) {
  const value = read()
  let changed = false
  for (const code of Object.keys(value)) {
    if (now - value[code] >= HOUR_MS) {
      delete value[code]
      changed = true
    }
  }
  if (changed) write(value)
}

export function markKicked(code: string) {
  const value = read()
  value[code] = Date.now()
  write(value)
}

export function isKicked(code: string): boolean {
  const at = read()[code]
  return at !== undefined && Date.now() - at < HOUR_MS
}
