import { Fragment, useEffect, useReducer, useRef, useState } from 'react'
import { BoardGrid, Chat, LoadingImage, PlayerList } from './components'
import { connect, publishRoom, randomCode, RelayMessage, unpublishRoom } from './lib/relay'
import {
  clampPoints, cleanImageUrl, downloadQuizFile, MAX_CATEGORIES, MAX_POINTS, MAX_QUESTIONS, MAX_ROWS,
  newId, parseQuizFile,
} from './lib/quizFile'
import { BoardDraft, BoardState, ChatLine, ChatMode, ChatScope, Question, QuizState, QuizStatus, ReviewRow, ScoreRow } from './lib/types'

const DRAFT_KEY = 'xquizit.draft.v4'
const LEGACY_DRAFT_KEY = 'xquizit.draft.v3'
const HEARTBEAT_MS = 20000
const CHAT_LIMIT = 200

// How people can join:
// - public-password: listed in Open rooms; the menu asks for the password. Direct links skip it.
// - public-open: listed in Open rooms; anyone can join from the menu.
// - link: not listed; only people with the link or code can join.
export type Access = 'public-password' | 'public-open' | 'link'

const ACCESS_LABEL: Record<Access, string> = {
  'public-password': 'Public, password for the menu',
  'public-open': 'Public, no password',
  'link': 'Link only (not listed)',
}

const ACCESS_HELP: Record<Access, string> = {
  'public-password': 'Listed in Open rooms. Players who pick it from the list enter the password. Links and codes skip it.',
  'public-open': 'Listed in Open rooms. Anyone can join from the list.',
  'link': 'Not listed. Only people with the link or code can find the room.',
}

// classic: a list of questions. board: a Jeopardy-style grid.
export type Format = 'classic' | 'board'

type Draft = { title: string; format: Format; questions: Question[]; board: BoardDraft }
type Entry = { name: string; score: number; online: boolean; socket: string }
type Answer = { name: string; text: string; decision: null | 'correct' | 'partial' | 'wrong'; awarded: number; ms: number }
type ChatAccess = { open: boolean; reason: string; channel: ChatScope }

// The open room. Kept in a ref so relay messages always see the current values.
type Live = {
  ws: WebSocket | null
  code: string
  title: string
  access: Access
  chatMode: ChatMode
  mode: Format
  categories: string[]
  used: Set<number> // board mode: tiles already played
  password: string
  ready: boolean
  closed: boolean
  questions: Question[]
  status: QuizStatus
  index: number
  answers: Answer[]
  players: Map<string, Entry>
  owners: Map<string, string>
  chat: ChatLine[]
  timer: number | null
  startedAt: number // when the current question opened, ms since epoch
  placement: boolean // scale points by finishing position
  resultsScreen: boolean // show a results screen after each question
}

function emptyBoard(): BoardDraft {
  return { categories: [], rowPoints: [], cells: [] }
}

function isBoard(v: unknown): v is BoardDraft {
  if (!v || typeof v !== 'object') return false
  const b = v as BoardDraft
  return Array.isArray(b.categories) && Array.isArray(b.rowPoints) && Array.isArray(b.cells)
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (raw) {
      const p = JSON.parse(raw) as Partial<Draft>
      return {
        title: p.title ?? '',
        format: p.format === 'board' ? 'board' : 'classic',
        questions: Array.isArray(p.questions) ? p.questions : [],
        board: isBoard(p.board) ? p.board : emptyBoard(),
      }
    }
    const legacy = localStorage.getItem(LEGACY_DRAFT_KEY)
    if (legacy) {
      const p = JSON.parse(legacy) as { title?: string; questions?: Question[] }
      return {
        title: p.title ?? '',
        format: 'classic',
        questions: Array.isArray(p.questions) ? p.questions : [],
        board: emptyBoard(),
      }
    }
  } catch {
    // fall through to an empty draft
  }
  return { title: '', format: 'classic', questions: [], board: emptyBoard() }
}

function rowsOf(b: BoardDraft): number {
  return b.rowPoints.length
}

function colsOf(b: BoardDraft): number {
  return b.categories.length
}

function filledCount(b: BoardDraft): number {
  return b.cells.filter((c) => c && c.prompt.trim()).length
}

// The question list the game plays, each with its column, row and category name
function boardQuestions(b: BoardDraft): { questions: Question[]; categories: string[] } {
  const cols = colsOf(b)
  const categories = b.categories.map((c, i) => c.trim() || `Category ${i + 1}`)
  const questions: Question[] = []
  if (cols === 0) return { questions, categories }
  b.cells.forEach((cell, i) => {
    if (!cell || !cell.prompt.trim()) return
    const col = i % cols
    questions.push({
      ...cell,
      prompt: cell.prompt.trim(),
      points: clampPoints(cell.points),
      category: categories[col],
      col,
      row: Math.floor(i / cols),
    })
  })
  return { questions, categories }
}

// Changing the board size keeps every cell that still fits
function resizeBoard(prev: BoardDraft, rows: number, cols: number): BoardDraft {
  const oldRows = rowsOf(prev)
  const oldCols = colsOf(prev)
  const categories = Array.from({ length: cols }, (_, c) => prev.categories[c] ?? `Category ${c + 1}`)
  const rowPoints = Array.from({ length: rows }, (_, r) => prev.rowPoints[r] ?? clampPoints(10 * (r + 1)))
  const cells: (Question | null)[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const keep = r < oldRows && c < oldCols
      cells.push(keep ? (prev.cells[r * oldCols + c] ?? null) : null)
    }
  }
  return { categories, rowPoints, cells }
}

function send(L: Live, message: object) {
  if (L.ws && L.ws.readyState === WebSocket.OPEN) L.ws.send(JSON.stringify(message))
}

// The stored player whose name matches, ignoring case
function playerKey(L: Live, name: string): string | undefined {
  const wanted = name.toLowerCase()
  return [...L.players.keys()].find((k) => k.toLowerCase() === wanted)
}

function scoresOf(L: Live): ScoreRow[] {
  return [...L.players.values()]
    .map((p) => ({ name: p.name, score: p.score, online: p.online }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
}

function onlineCount(L: Live): number {
  return [...L.players.values()].filter((p) => p.online).length
}

// The board as players see it, in the order the questions were built
function boardOf(L: Live): BoardState {
  return {
    categories: L.categories,
    tiles: L.questions.map((q, index) => ({
      index,
      col: q.col ?? 0,
      row: q.row ?? 0,
      points: q.points,
      used: L.used.has(index),
    })),
  }
}

// Points for a correct answer. With placement scoring, the Nth fastest answer marked
// correct gets less: 100%, 80%, 60%, 40%, then 20% for everyone after that.
function correctValue(L: Live, answer: Answer): number {
  const full = L.questions[L.index]?.points ?? 0
  if (!L.placement) return full
  const ahead = L.answers.filter((a) => a !== answer && a.awarded > 0 && a.ms < answer.ms).length
  const share = Math.max(20, 100 - 20 * ahead)
  return Math.round((full * share) / 100)
}

// Players marked correct or partial, fastest first, for the results screen
function reviewRowsOf(L: Live): ReviewRow[] {
  return L.answers
    .filter((a) => a.awarded > 0)
    .sort((a, b) => a.ms - b.ms)
    .map((a) => ({ name: a.name, ms: a.ms, points: a.awarded }))
}

function stateMessage(L: Live): { type: 'state' } & QuizState {
  const q = L.questions[L.index]
  const showing = L.status === 'question' && q !== undefined
  return {
    type: 'state',
    quizTitle: L.title,
    status: L.status,
    index: L.index,
    total: L.questions.length,
    prompt: showing ? q.prompt : '',
    imageUrl: showing ? q.imageUrl : '',
    points: showing ? q.points : 0,
    scores: scoresOf(L),
    board: L.mode === 'board' ? boardOf(L) : undefined,
    review: L.status === 'review' ? reviewRowsOf(L) : undefined,
  }
}

// Without "to", the relay delivers to every player
function broadcastState(L: Live) {
  send(L, stateMessage(L))
}

// A player's chat group: everyone outside a question, otherwise answered or waiting
function channelOf(L: Live, name: string): ChatScope {
  if (L.status !== 'question') return 'all'
  return L.answers.some((a) => a.name === name && a.decision) ? 'answered' : 'waiting'
}

function chatAccess(L: Live, name: string): ChatAccess {
  const channel = channelOf(L, name)
  if (L.chatMode === 'off') return { open: false, reason: 'The host has turned chat off.', channel }
  if (L.chatMode === 'after-answer' && channel === 'waiting') {
    return { open: false, reason: 'Chat opens once your answer is marked.', channel }
  }
  return { open: true, reason: '', channel }
}

// Whether a chat line reaches a player: they must have chat open, and the line must be for their group
function visibleTo(L: Live, line: ChatLine, name: string): boolean {
  if (line.scope === 'host') return false
  const access = chatAccess(L, name)
  if (!access.open) return false
  const scope = line.scope ?? 'all'
  return access.channel === 'all' || scope === 'all' || scope === access.channel
}

function syncChatAccess(L: Live) {
  for (const p of L.players.values()) {
    if (!p.online) continue
    const a = chatAccess(L, p.name)
    send(L, { type: 'chat_access', to: p.socket, open: a.open, reason: a.reason, channel: a.channel })
  }
}

function addChat(L: Live, line: ChatLine) {
  L.chat = [...L.chat, line].slice(-CHAT_LIMIT)
  for (const p of L.players.values()) {
    if (p.online && visibleTo(L, line, p.name)) {
      send(L, { type: 'chat', to: p.socket, name: line.name, text: line.text, system: line.system ?? false })
    }
  }
}

// Keeps the room in the Open rooms list while it is public
function publishListing(L: Live) {
  if (L.access === 'link' || !L.ready || L.closed) return
  void publishRoom({
    code: L.code,
    title: L.title,
    players: onlineCount(L),
    passwordProtected: L.access === 'public-password',
  })
}

function removeListing(L: Live) {
  if (L.access !== 'link') void unpublishRoom(L.code)
}

function stopRoom(L: Live) {
  if (L.timer !== null) window.clearInterval(L.timer)
  L.timer = null
  removeListing(L)
  L.ws?.close(1000, 'host closed the room')
}

function handleMessage(L: Live, m: RelayMessage, notify: () => void) {
  const from = typeof m.from === 'string' ? m.from : ''

  if (m.type === 'welcome') {
    L.ready = true
    publishListing(L)
    notify()
    return
  }

  if (m.type === 'join_request') {
    const name = String(m.name ?? '').trim().slice(0, 24)
    // The password only applies to players who picked the room from the Open rooms list
    const needsPassword = L.access === 'public-password' && m.via === 'menu'
    if (needsPassword && String(m.password ?? '') !== L.password) {
      send(L, { type: 'join_result', to: from, ok: false, error: 'Wrong room password.' })
      return
    }
    if (!name) {
      send(L, { type: 'join_result', to: from, ok: false, error: 'Enter a name.' })
      return
    }
    // Names match regardless of case. A name that is online cannot be taken by anyone else;
    // a name that is offline is a rejoin, so the player keeps their score.
    const key = playerKey(L, name)
    const existing = key !== undefined ? L.players.get(key) : undefined
    if (existing?.online) {
      send(L, { type: 'join_result', to: from, ok: false, error: `The name "${existing.name}" is already taken in this room. Pick another name.` })
      return
    }
    const displayName = existing ? existing.name : name
    L.players.set(displayName, existing
      ? { ...existing, online: true, socket: from }
      : { name: displayName, score: 0, online: true, socket: from })
    L.owners.set(from, displayName)
    send(L, {
      type: 'join_result',
      to: from,
      ok: true,
      name: displayName,
      state: stateMessage(L),
      chat: L.chat.filter((l) => visibleTo(L, l, displayName)).slice(-50),
    })
    addChat(L, { name: '', text: `${displayName} ${existing ? 'rejoined' : 'joined'}`, system: true, scope: 'all' })
    syncChatAccess(L)
    publishListing(L)
    notify()
    return
  }

  if (m.type === 'leave') {
    const name = L.owners.get(from)
    if (name) {
      const p = L.players.get(name)
      if (p) p.online = false
      L.owners.delete(from)
      addChat(L, { name: '', text: `${name} left`, system: true, scope: 'all' })
      publishListing(L)
      notify()
    }
    return
  }

  if (m.type === 'answer') {
    const name = L.owners.get(from)
    if (!name || L.status !== 'question') return
    if (L.answers.some((a) => a.name === name)) return // one answer per player per question
    L.answers.push({ name, text: String(m.text ?? '').slice(0, 300), decision: null, awarded: 0, ms: Math.max(0, Date.now() - L.startedAt) })
    notify()
    return
  }

  if (m.type === 'chat') {
    const name = L.owners.get(from)
    const text = String(m.text ?? '').trim().slice(0, 200)
    if (!name || !text) return
    const access = chatAccess(L, name)
    if (!access.open) return
    addChat(L, { name, text, scope: access.channel })
    notify()
  }
}

// Award any number of points for an answer, from 0 up to the question's points.
// Changing an earlier award only moves the difference, so manual score edits are kept.
function award(L: Live, answer: Answer, points: number, notify: () => void) {
  const p = L.players.get(answer.name)
  if (!p) return
  const full = L.questions[L.index]?.points ?? 0
  const pts = Math.max(0, Math.min(full, Math.round(points)))
  p.score += pts - answer.awarded
  answer.awarded = pts
  answer.decision = pts === 0 ? 'wrong' : pts >= full ? 'correct' : 'partial'
  if (p.online) {
    send(L, { type: 'result', to: p.socket, correct: pts > 0, points: pts, partial: pts > 0 && pts < full })
  }
  broadcastState(L)
  syncChatAccess(L)
  notify()
}

// Lets a player answer again. Players who already have points on this question keep their answer.
function resetBuzzer(L: Live, name: string) {
  const answer = L.answers.find((a) => a.name === name)
  if (!answer || answer.awarded > 0) return
  L.answers = L.answers.filter((a) => a !== answer)
  const p = L.players.get(name)
  if (p?.online) send(L, { type: 'reset', to: p.socket })
}

// Set a player's total directly, e.g. to fix a mistake or apply a penalty
// Removes a player from the room and stores the kick in this room's relay cache,
// so the same name cannot rejoin with this room code
function kickPlayer(L: Live, name: string, silent: boolean) {
  const p = L.players.get(name)
  if (!p) return
  send(L, { type: 'kick', to: p.socket ?? null, name })
  L.owners.delete(p.socket)
  L.players.delete(name)
  L.answers = L.answers.filter((a) => a.name !== name)
  addChat(L, {
    name: '',
    text: silent ? `${name} was removed quietly` : `${name} was removed by the host`,
    system: true,
    scope: silent ? 'host' : 'all',
    kick: { name, silent, lifted: false },
  })
  syncChatAccess(L)
  publishListing(L)
}

// Shift+click on a removal line in chat lets that name rejoin
function liftKick(L: Live, index: number) {
  const line = L.chat[index]
  if (!line?.kick || line.kick.lifted) return
  send(L, { type: 'unkick', name: line.kick.name })
  const { name, silent } = line.kick
  L.chat = L.chat.map((l, i) => (i === index ? { ...l, text: `${name} can rejoin`, kick: { name, silent, lifted: true } } : l))
  if (!silent) addChat(L, { name: '', text: `${name} was allowed back in`, system: true, scope: 'all' })
  publishListing(L)
}

function setScore(L: Live, name: string, score: number) {
  const p = L.players.get(name)
  if (!p) return
  p.score = Math.max(-9999, Math.min(9999, Math.round(score)))
  broadcastState(L)
}

function statusLabel(L: Live): string {
  if (L.status === 'lobby') return 'Waiting to start'
  if (L.status === 'board') return 'Pick a question'
  if (L.status === 'question') return `Question ${L.index + 1} of ${L.questions.length}`
  if (L.status === 'review') return 'Results'
  if (L.status === 'scores') return 'Scores'
  return 'Ended'
}

function roomLink(code: string): string {
  return `${window.location.origin}${window.location.pathname}?room=${code}`
}

export function Host() {
  const [draft, setDraft] = useState<Draft>(loadDraft)
  const [access, setAccess] = useState<Access>('public-password')
  const [chatMode, setChatMode] = useState<ChatMode>('on')
  const [placement, setPlacement] = useState(false)
  const [resultsScreen, setResultsScreen] = useState(false)
  const [password, setPassword] = useState('')
  const [editing, setEditing] = useState<number | null>(null) // board cell open in the dialog
  const [resizing, setResizing] = useState(false)
  const [hostScope, setHostScope] = useState<ChatScope>('all')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [copied, setCopied] = useState(false)
  const [, bump] = useReducer((n: number) => n + 1, 0)
  const live = useRef<Live | null>(null)
  const importInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft))
  }, [draft])

  const L = live.current

  // Classic list actions
  function setTitle(title: string) {
    setDraft((d) => ({ ...d, title }))
  }

  function setFormat(format: Format) {
    setDraft((d) => ({ ...d, format }))
    setEditing(null)
    setResizing(false)
  }

  function patchQuestion(id: string, patch: Partial<Question>) {
    setDraft((d) => ({ ...d, questions: d.questions.map((q) => (q.id === id ? { ...q, ...patch } : q)) }))
  }

  function addQuestion() {
    if (draft.questions.length >= MAX_QUESTIONS) return
    const q: Question = { id: newId(), prompt: '', imageUrl: '', points: 10, answer: '' }
    setDraft((d) => ({ ...d, questions: [...d.questions, q] }))
  }

  function duplicate(id: string) {
    setDraft((d) => {
      const i = d.questions.findIndex((q) => q.id === id)
      if (i < 0 || d.questions.length >= MAX_QUESTIONS) return d
      const copy = { ...d.questions[i], id: newId() }
      const next = [...d.questions]
      next.splice(i + 1, 0, copy)
      return { ...d, questions: next }
    })
  }

  function remove(id: string) {
    setDraft((d) => ({ ...d, questions: d.questions.filter((q) => q.id !== id) }))
  }

  function move(id: string, dir: -1 | 1) {
    setDraft((d) => {
      const i = d.questions.findIndex((q) => q.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= d.questions.length) return d
      const next = [...d.questions]
      ;[next[i], next[j]] = [next[j], next[i]]
      return { ...d, questions: next }
    })
  }

  // Board actions
  function patchBoard(fn: (b: BoardDraft) => BoardDraft) {
    setDraft((d) => ({ ...d, board: fn(d.board) }))
  }

  function setCategory(col: number, name: string) {
    patchBoard((b) => ({ ...b, categories: b.categories.map((c, i) => (i === col ? name : c)) }))
  }

  // Sets the points for a whole row, including every question already in it
  function setRowPoints(row: number, value: number) {
    const pts = clampPoints(value)
    patchBoard((b) => {
      const cols = colsOf(b)
      return {
        ...b,
        rowPoints: b.rowPoints.map((p, i) => (i === row ? pts : p)),
        cells: b.cells.map((cell, i) => (cell && Math.floor(i / cols) === row ? { ...cell, points: pts } : cell)),
      }
    })
  }

  function patchCell(index: number, patch: Partial<Question>) {
    patchBoard((b) => ({ ...b, cells: b.cells.map((cell, i) => (i === index && cell ? { ...cell, ...patch } : cell)) }))
  }

  // Clicking an empty slot creates its question, using the row's points
  function openCell(index: number) {
    patchBoard((b) => {
      if (b.cells[index]) return b
      const row = Math.floor(index / colsOf(b))
      const cells = [...b.cells]
      cells[index] = { id: newId(), prompt: '', imageUrl: '', points: b.rowPoints[row], answer: '' }
      return { ...b, cells }
    })
    setEditing(index)
  }

  // Copies a question into the nearest empty slot: the rest of its row first, then the board
  function duplicateCell(index: number) {
    const b = draft.board
    const cols = colsOf(b)
    const rowStart = Math.floor(index / cols) * cols
    const order = [
      ...Array.from({ length: cols - (index - rowStart) - 1 }, (_, k) => index + 1 + k),
      ...b.cells.map((_, i) => i),
    ]
    const target = order.find((i) => i !== index && b.cells[i] === null)
    if (target === undefined || !b.cells[index]) {
      setError('There is no empty slot to copy into. Clear a slot or add a row or category first.')
      return
    }
    const source = b.cells[index]!
    patchBoard((cur) => {
      const cells = [...cur.cells]
      cells[target] = { ...source, id: newId() }
      return { ...cur, cells }
    })
    setEditing(target)
    setError('')
  }

  function removeCell(index: number) {
    patchBoard((b) => ({ ...b, cells: b.cells.map((cell, i) => (i === index ? null : cell)) }))
    setEditing(null)
  }

  // Dragging a question onto another slot moves it there, or swaps the two
  function moveCell(from: number, to: number) {
    patchBoard((b) => {
      const cells = [...b.cells]
      ;[cells[from], cells[to]] = [cells[to], cells[from]]
      return { ...b, cells }
    })
  }

  function resize(rows: number, cols: number) {
    const b = draft.board
    const oldCols = colsOf(b)
    const dropped = b.cells.filter(
      (cell, i) => cell && cell.prompt.trim() && (Math.floor(i / oldCols) >= rows || i % oldCols >= cols),
    ).length
    if (dropped > 0 && !confirm(`Shrinking the board removes ${dropped} question${dropped === 1 ? '' : 's'} with text. Continue?`)) {
      return
    }
    setDraft((d) => ({ ...d, board: resizeBoard(d.board, rows, cols) }))
    setResizing(false)
    setEditing(null)
  }

  function clearAll() {
    if (draft.format === 'board') {
      if (!confirm('Remove every question from the board?')) return
      patchBoard((b) => ({ ...b, cells: b.cells.map(() => null) }))
    } else {
      if (!confirm('Remove every question from this quiz?')) return
      setDraft((d) => ({ ...d, questions: [] }))
    }
    setEditing(null)
  }

  // Import and export
  async function importFile(file: File) {
    try {
      const parsed = parseQuizFile(await file.text())
      const title = draft.title.trim() ? draft.title : parsed.title
      if (parsed.format === 'board' && parsed.board) {
        const incoming = parsed.board
        if (draft.format === 'board' && filledCount(draft.board) > 0 && !confirm('Replace the current board with the one in this file?')) return
        setDraft((d) => ({ ...d, format: 'board', title, board: incoming }))
        setNotice(`Imported a board with ${incoming.categories.length} categories. Switched to board format.`)
      } else {
        const room = MAX_QUESTIONS - draft.questions.length
        const added = parsed.questions.slice(0, Math.max(0, room))
        setDraft((d) => ({ ...d, format: 'classic', title, questions: [...d.questions, ...added] }))
        setNotice(`Imported ${added.length} question${added.length === 1 ? '' : 's'}. Switched to classic format.`)
      }
      setError('')
    } catch (err) {
      setNotice('')
      setError(err instanceof Error ? err.message : 'Could not import that file.')
    } finally {
      if (importInput.current) importInput.current.value = ''
    }
  }

  // Room actions
  function openRoom() {
    const isBoardMode = draft.format === 'board'
    const built = isBoardMode
      ? boardQuestions(draft.board)
      : { questions: draft.questions.map((q) => ({ ...q })), categories: [] as string[] }
    if (built.questions.length === 0) {
      setError(isBoardMode ? 'Add at least one question to the board first.' : 'Add at least one question first.')
      return
    }
    if (access === 'public-password' && password.length < 4) {
      setError('Use a room password of at least 4 characters, or pick a room type without one.')
      return
    }
    setError('')
    const code = randomCode()
    const room: Live = {
      ws: null,
      code,
      title: draft.title.trim() || 'Quiz',
      access,
      chatMode,
      mode: draft.format,
      categories: built.categories,
      used: new Set<number>(),
      password: access === 'public-password' ? password : '',
      ready: false,
      closed: false,
      questions: built.questions,
      status: 'lobby',
      index: -1,
      answers: [],
      players: new Map(),
      owners: new Map(),
      chat: [],
      timer: null,
      startedAt: 0,
      placement,
      resultsScreen,
    }
    live.current = room
    room.ws = connect(
      code,
      true,
      (m) => {
        if (live.current === room) handleMessage(room, m, bump)
      },
      () => {
        if (room.timer !== null) window.clearInterval(room.timer)
        room.timer = null
        removeListing(room)
        room.closed = true
        room.ready = false
        bump()
      },
    )
    room.timer = window.setInterval(() => publishListing(room), HEARTBEAT_MS)
    // Take the room off the list if the host closes the tab
    window.addEventListener('pagehide', () => removeListing(room), { once: true })
    bump()
  }

  function startBoard() {
    if (!L || !L.ready) return
    L.status = 'board'
    broadcastState(L)
    syncChatAccess(L)
    bump()
  }

  function openTile(index: number) {
    if (!L || !L.ready || L.used.has(index)) return
    L.used.add(index)
    L.status = 'question'
    L.index = index
    L.answers = []
    L.startedAt = Date.now()
    broadcastState(L)
    syncChatAccess(L)
    bump()
  }

  // Shift+click on an answered tile puts it back on the board
  function restoreTile(index: number) {
    if (!L || !L.ready || !L.used.has(index)) return
    L.used.delete(index)
    broadcastState(L)
    bump()
  }

  function backToBoard() {
    if (!L || !L.ready) return
    L.status = 'board'
    broadcastState(L)
    syncChatAccess(L)
    bump()
  }

  function startNext() {
    if (!L || !L.ready || L.index + 1 >= L.questions.length) return
    L.status = 'question'
    L.index += 1
    L.answers = []
    L.startedAt = Date.now()
    broadcastState(L)
    syncChatAccess(L)
    bump()
  }

  function setStatus(status: QuizStatus) {
    if (!L || !L.ready) return
    L.status = status
    broadcastState(L)
    syncChatAccess(L)
    bump()
  }

  function closeRoom() {
    if (!L) return
    stopRoom(L)
    L.closed = true
    L.ready = false
    bump()
  }

  function hostChat(text: string) {
    if (!L || !L.ready) return
    addChat(L, { name: 'Host', text, scope: hostScope })
    bump()
  }

  function copyLink() {
    if (!L) return
    navigator.clipboard?.writeText(roomLink(L.code))
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  // Setup: the editor
  if (!L) {
    const isBoardMode = draft.format === 'board'
    const playable = isBoardMode ? boardQuestions(draft.board).questions : draft.questions
    const total = playable.reduce((s, q) => s + q.points, 0)
    const boardEmpty = rowsOf(draft.board) === 0
    const count = draft.questions.length
    const editingCell = editing !== null ? draft.board.cells[editing] : null

    return (
      <div className="editor">
        <header className="editor-head">
          <input className="title-input" placeholder="Untitled quiz" value={draft.title}
            onChange={(e) => setTitle(e.target.value)} maxLength={80} aria-label="Quiz title" />
          <div className="toolbar">
            <button className="btn-ghost" onClick={() => importInput.current?.click()}>Import</button>
            <button className="btn-ghost" disabled={playable.length === 0}
              onClick={() => downloadQuizFile(draft.title, draft.questions, isBoardMode ? draft.board : undefined)}>
              Export
            </button>
            <button className="btn-ghost" disabled={count === 0 && filledCount(draft.board) === 0} onClick={clearAll}>
              Clear
            </button>
            <input ref={importInput} type="file" accept="application/json,.json" hidden
              onChange={(e) => { const f = e.target.files?.[0]; if (f) importFile(f) }} />
          </div>
        </header>

        {(notice || error) && (
          <p className={error ? 'banner bad' : 'banner good'}>{error || notice}</p>
        )}

        {isBoardMode ? (
          boardEmpty || resizing ? (
            <div className="board-setup">
              <BoardSizePicker onPick={resize} />
              {!boardEmpty && <button className="btn-ghost small-btn" onClick={() => setResizing(false)}>Cancel</button>}
            </div>
          ) : (
            <BoardEditor
              board={draft.board}
              onCategory={setCategory}
              onRowPoints={setRowPoints}
              onOpen={openCell}
              onMove={moveCell}
              onResize={() => setResizing(true)}
            />
          )
        ) : (
          <div className="qlist">
            {count === 0 && (
              <div className="empty">
                <strong>No questions yet</strong>
                <span className="muted">Add one, or import a quiz file you exported earlier.</span>
              </div>
            )}
            {draft.questions.map((q, i) => (
              <article className="qcard" key={q.id}>
                <div className="qnum">{i + 1}</div>
                <div className="qbody">
                  <input className="qprompt" placeholder="Type the question" value={q.prompt} maxLength={500}
                    onChange={(e) => patchQuestion(q.id, { prompt: e.target.value })} />
                  <div className="qfields">
                    <input className="input flat" placeholder="Image URL (optional)" value={q.imageUrl}
                      onChange={(e) => patchQuestion(q.id, { imageUrl: e.target.value.trim() })} />
                    <input className="input flat" placeholder="Answer (only you see this)" value={q.answer} maxLength={200}
                      onChange={(e) => patchQuestion(q.id, { answer: e.target.value })} />
                    <label className="points">
                      <span>Points</span>
                      <input className="input flat" type="number" min={1} max={MAX_POINTS} value={q.points}
                        onChange={(e) => patchQuestion(q.id, { points: clampPoints(Number(e.target.value)) })} />
                    </label>
                  </div>
                  <QuestionPreview prompt={q.prompt} imageUrl={q.imageUrl}
                    onPromptChange={(text) => patchQuestion(q.id, { prompt: text })} />
                </div>
                <div className="qactions">
                  <button className="icon-btn" title="Move up" aria-label="Move up" disabled={i === 0} onClick={() => move(q.id, -1)}><Icon name="up" /></button>
                  <button className="icon-btn" title="Move down" aria-label="Move down" disabled={i === count - 1} onClick={() => move(q.id, 1)}><Icon name="down" /></button>
                  <button className="icon-btn" title="Duplicate" aria-label="Duplicate" onClick={() => duplicate(q.id)}><Icon name="duplicate" /></button>
                  <button className="icon-btn danger" title="Delete" aria-label="Delete" onClick={() => remove(q.id)}><Icon name="delete" /></button>
                </div>
              </article>
            ))}
            <button className="add-question" onClick={addQuestion} disabled={count >= MAX_QUESTIONS}>
              + Add question
            </button>
          </div>
        )}

        {editingCell && editing !== null && (
          <CellDialog
            cell={editingCell}
            onPatch={(patch) => patchCell(editing, patch)}
            onRemove={() => removeCell(editing)}
            onDuplicate={() => duplicateCell(editing)}
            onClose={() => setEditing(null)}
          />
        )}

        <footer className="editor-foot">
          <div className="foot-info">
            <div className="small">
              {playable.length} question{playable.length === 1 ? '' : 's'} · {total} points total
              {isBoardMode && !boardEmpty && (
                <span className="muted"> · {rowsOf(draft.board) * colsOf(draft.board) - filledCount(draft.board)} empty slots</span>
              )}
            </div>
            <div className="muted small">{ACCESS_HELP[access]}</div>
          </div>
          <div className="foot-open">
            <select className="input" value={draft.format} onChange={(e) => setFormat(e.target.value as Format)} aria-label="Format">
              <option value="classic">Format: classic</option>
              <option value="board">Format: board</option>
            </select>
            <select className="input" value={chatMode} onChange={(e) => setChatMode(e.target.value as ChatMode)} aria-label="Chat">
              <option value="on">Chat: on for everyone</option>
              <option value="after-answer">Chat: after answer only</option>
              <option value="off">Chat: off</option>
            </select>
            <select className="input" value={placement ? 'placement' : 'fixed'} onChange={(e) => setPlacement(e.target.value === 'placement')} aria-label="Scoring">
              <option value="fixed">Scoring: full points</option>
              <option value="placement">Scoring: by finish position</option>
            </select>
            <label className="small check-line">
              <input type="checkbox" checked={resultsScreen} onChange={(e) => setResultsScreen(e.target.checked)} /> Results screen after each question
            </label>
            <select className="input" value={access} onChange={(e) => setAccess(e.target.value as Access)} aria-label="Room type">
              {(Object.keys(ACCESS_LABEL) as Access[]).map((a) => (
                <option key={a} value={a}>{ACCESS_LABEL[a]}</option>
              ))}
            </select>
            {access === 'public-password' && (
              <input className="input" type="password" placeholder="Room password (4+ characters)" value={password}
                onChange={(e) => setPassword(e.target.value)} />
            )}
            <button className="btn" disabled={playable.length === 0} onClick={openRoom}>Open room</button>
          </div>
        </footer>
      </div>
    )
  }

  if (L.closed) {
    return (
      <section className="card narrow">
        <h2>Room closed</h2>
        <p className="muted">The connection ended and players have been disconnected.</p>
        <button className="btn" onClick={() => { live.current = null; bump() }}>Back to editor</button>
      </section>
    )
  }

  if (!L.ready) {
    return (
      <section className="card narrow">
        <h2>Opening room…</h2>
        <p className="muted">Connecting to the relay.</p>
      </section>
    )
  }

  const current = L.questions[L.index]
  const canAdvance = L.status !== 'ended' && L.index + 1 < L.questions.length
  const scores = scoresOf(L)
  // Show scope on lines the host can't tell apart, e.g. "Sam (waiting)"
  const hostLines: ChatLine[] = L.chat.map((l) => ({
    ...l,
    name: l.system || !l.scope || l.scope === 'all' ? l.name : `${l.name} (${l.scope})`,
  }))

  return (
    <div className="board">
      <div className="topbar">
        <div className="top-title">
          <strong>{L.title}</strong>
          <span className="pill">{statusLabel(L)}</span>
        </div>
        <div className="top-room">
          <span className="muted small">Room</span>
          <span className="room-code">{L.code}</span>
          <span className="pill">{ACCESS_LABEL[L.access]}</span>
          <button className="btn-ghost small-btn" onClick={copyLink}>{copied ? 'Copied' : 'Copy link'}</button>
        </div>
        <div className="top-controls">
          {L.mode === 'classic' ? (
            <button className="btn" disabled={!canAdvance} onClick={startNext}>
              {L.index < 0 ? 'Start' : 'Next question'}
            </button>
          ) : L.status === 'lobby' ? (
            <button className="btn" disabled={L.questions.length === 0} onClick={startBoard}>Open board</button>
          ) : (L.status === 'question' || L.status === 'review' || L.status === 'scores') ? (
            <button className="btn" onClick={backToBoard}>Back to board</button>
          ) : null}
          {L.resultsScreen && L.status === 'question' && <button className="btn-ghost" onClick={() => setStatus('review')}>Show results</button>}
          <button className="btn-ghost" disabled={L.status === 'ended'} onClick={() => setStatus('scores')}>Scores</button>
          <button className="btn-ghost" disabled={L.status === 'ended'} onClick={() => setStatus('ended')}>End</button>
          <button className="btn-danger" onClick={closeRoom}>Close</button>
        </div>
      </div>

      <div className="columns">
        <aside className="host-left">
          <PlayerList
            scores={scores}
            onSetScore={(name, s) => { setScore(L, name, s); bump() }}
            onKick={(name, silent) => { kickPlayer(L, name, silent); bump() }}
          />
        </aside>

        <main className="stage">
          {L.status === 'lobby' && (
            <div className="stage-card center">
              <p className="muted">
                {L.access === 'link'
                  ? 'Share this link or code with your players'
                  : 'Your room is listed under Open rooms. Share the link too if you like'}
              </p>
              <div className="big-code">{L.code}</div>
              <p className="link-line">{roomLink(L.code)}</p>
              <p className="muted small">{L.questions.length} question{L.questions.length === 1 ? '' : 's'} ready. Press Start when everyone has joined.</p>
            </div>
          )}

          {L.status === 'question' && current && (
            <div className="stage-card">
              <div className="stage-meta">Question {L.index + 1} of {L.questions.length} · {current.points} pts</div>
              <h2 className="stage-prompt">{current.prompt}</h2>
              {cleanImageUrl(current.imageUrl) && <LoadingImage key={cleanImageUrl(current.imageUrl)} className="stage-image" src={cleanImageUrl(current.imageUrl)} />}
              <p className="answer-key">Answer: <strong>{current.answer || 'not set'}</strong></p>

              <h3>Answers <span className="count">{L.answers.length}</span></h3>
              {L.answers.length === 0 && <p className="muted">Waiting for answers.</p>}
              <ul className="answer-list">
                {L.answers.map((a) => (
                  <li key={a.name} className={a.decision ? `decided-${a.decision}` : ''}>
                    <div className="answer-text"><strong>{a.name}</strong> {a.text || <em className="muted">(blank)</em>}</div>
                    <div className="answer-actions">
                      {a.decision && <span className="awarded">+{a.awarded}</span>}
                      <button className="btn-ghost small-btn" onClick={() => award(L, a, correctValue(L, a), bump)}>Correct</button>
                      <button className="btn-ghost small-btn" title="Half of the correct value" onClick={() => award(L, a, Math.round(correctValue(L, a) / 2), bump)}>Half</button>
                      <PartialAward max={current.points} onAward={(pts) => award(L, a, pts, bump)} />
                      <button className="btn-ghost small-btn" onClick={() => award(L, a, 0, bump)}>Wrong</button>
                      {a.awarded === 0 && <button className="btn-ghost small-btn" title="Let this player answer again" onClick={() => { resetBuzzer(L, a.name); bump() }}>Reset</button>}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {L.status === 'board' && (
            <div className="stage-card">
              <div className="stage-meta">Board · click a tile to ask it</div>
              <BoardGrid board={boardOf(L)} onPick={openTile} onRestore={restoreTile} />
            </div>
          )}

          {L.status === 'review' && (
            <div className="stage-card">
              <div className="stage-meta">Question {L.index + 1} of {L.questions.length} · results</div>
              <h2>Results</h2>
              <ol className="review-list">
                {reviewRowsOf(L).map((row, i) => (
                  <li key={row.name}>
                    <span className="rank">{i + 1}</span>
                    <span className="pname">{row.name}</span>
                    <span className="muted">{(row.ms / 1000).toFixed(2)}s</span>
                    <strong>+{row.points}</strong>
                  </li>
                ))}
              </ol>
              {reviewRowsOf(L).length === 0 && <p className="muted">No correct answers this question.</p>}
            </div>
          )}

          {L.status === 'scores' && <Leaderboard scores={scores} />}

          {L.status === 'ended' && (
            <>
              <div className="stage-card center">
                <h2>Quiz over</h2>
                <p className="muted">Final scores</p>
              </div>
              <Leaderboard scores={scores} />
            </>
          )}
        </main>

        <aside className="host-side">
          <div className="chat-controls">
            <label className="small">Chat
              <select className="input flat" value={L.chatMode} onChange={(e) => { L.chatMode = e.target.value as ChatMode; syncChatAccess(L); bump() }}>
                <option value="on">On for everyone</option>
                <option value="after-answer">After answer only</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label className="small">Post to
              <select className="input flat" value={hostScope} onChange={(e) => setHostScope(e.target.value as ChatScope)}>
                <option value="all">Everyone</option>
                <option value="answered">Answered players</option>
                <option value="waiting">Still answering</option>
              </select>
            </label>
          </div>
          <Chat lines={hostLines} onSend={hostChat} me="Host" onLineShiftClick={(i) => { if (L) { liftKick(L, i); bump() } }} />
        </aside>
      </div>
    </div>
  )
}

function Leaderboard({ scores }: { scores: ScoreRow[] }) {
  return (
    <div className="stage-card">
      <h2>Leaderboard</h2>
      <ol className="leaderboard">
        {scores.slice(0, 10).map((row, i) => (
          <li key={row.name}>
            <span className="rank">{i + 1}</span>
            <span className="pname">{row.name}</span>
            <strong>{row.score}</strong>
          </li>
        ))}
      </ol>
    </div>
  )
}

// Partial credit: a points box and an award button
function PartialAward({ max, onAward }: { max: number; onAward: (points: number) => void }) {
  const [value, setValue] = useState('')
  const n = Number(value)
  const valid = value.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= max
  return (
    <form className="partial" onSubmit={(e) => {
      e.preventDefault()
      if (!valid) return
      onAward(Math.round(n))
      setValue('')
    }}>
      <input className="input flat partial-input" type="number" min={0} max={max} step={1} value={value}
        placeholder={`0–${max}`} onChange={(e) => setValue(e.target.value)} aria-label="Partial points" />
      <button className="btn-ghost small-btn" type="submit" disabled={!valid}>Partial</button>
    </form>
  )
}

// Edit any player's total directly. Commits on blur or Enter.
type IconName = 'up' | 'down' | 'duplicate' | 'delete'

function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {name === 'up' && <path d="M12 19V5M5 12l7-7 7 7" />}
      {name === 'down' && <path d="M12 5v14M19 12l-7 7-7-7" />}
      {name === 'duplicate' && (<><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></>)}
      {name === 'delete' && (<><path d="M4 7h16M9 7V4h6v3" /><path d="M6 7l1 13h10l1-13" /></>)}
    </svg>
  )
}

// Shows the question the way players will see it. With an image, the question box
// sits over the top of the image. Without one, the text is centred on the frame.
// When onPromptChange is given, the text in the box can be edited in place.
function QuestionPreview({ prompt, imageUrl, onPromptChange }: {
  prompt: string
  imageUrl: string
  onPromptChange?: (text: string) => void
}) {
  const image = cleanImageUrl(imageUrl)
  const text = prompt.trim() || 'Your question appears here'
  // Keyed on the image only, so typing in the box doesn't remount it and lose the caret
  return (
    <div className="preview-wrap">
      <span className="preview-label">Preview{onPromptChange ? ' · select the text to edit it' : ''}</span>
      <div key={image} className={`qpreview ${image ? 'has-image' : 'text-only'}`}>
        {onPromptChange ? (
          <EditableText className="qpreview-box" value={prompt} placeholder="Type the question" max={500} onChange={onPromptChange} />
        ) : (
          <div className="qpreview-box">{text}</div>
        )}
        {image && (
          <div className="qpreview-media">
            <LoadingImage key={image} className="qpreview-image" src={image} wrapClassName="fill" />
          </div>
        )}
      </div>
    </div>
  )
}

// A single-line text box that looks like the preview. Enter is blocked and pasted text is plain.
function EditableText({ value, placeholder, max, onChange, className }: {
  value: string
  placeholder: string
  max: number
  onChange: (text: string) => void
  className: string
}) {
  const ref = useRef<HTMLDivElement>(null)

  // Only write to the DOM when the value came from outside (e.g. the editor changed it)
  useEffect(() => {
    const el = ref.current
    if (el && el.textContent !== value) el.textContent = value
  }, [value])

  return (
    <div
      ref={ref}
      className={`${className} editable`}
      contentEditable
      suppressContentEditableWarning
      role="textbox"
      aria-label={placeholder}
      data-placeholder={placeholder}
      spellCheck={false}
      onInput={(e) => {
        const text = (e.currentTarget.textContent ?? '').replace(/\s*\n\s*/g, ' ').slice(0, max)
        onChange(text)
      }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }}
      onPaste={(e) => {
        e.preventDefault()
        const plain = e.clipboardData.getData('text/plain').replace(/\s+/g, ' ')
        document.execCommand('insertText', false, plain)
      }}
    />
  )
}

// Excel-style size picker: hover to choose categories (across) and questions per category (down)
function BoardSizePicker({ onPick }: { onPick: (rows: number, cols: number) => void }) {
  const [hover, setHover] = useState({ rows: 0, cols: 0 })
  return (
    <div className="size-picker">
      <div className="size-grid" style={{ gridTemplateColumns: `repeat(${MAX_CATEGORIES}, 20px)` }}
        onMouseLeave={() => setHover({ rows: 0, cols: 0 })}>
        {Array.from({ length: MAX_ROWS * MAX_CATEGORIES }, (_, i) => {
          const rows = Math.floor(i / MAX_CATEGORIES) + 1
          const cols = (i % MAX_CATEGORIES) + 1
          return (
            <button
              key={i}
              type="button"
              className={`size-cell ${rows <= hover.rows && cols <= hover.cols ? 'on' : ''}`}
              onMouseEnter={() => setHover({ rows, cols })}
              onFocus={() => setHover({ rows, cols })}
              onClick={() => onPick(rows, cols)}
              aria-label={`${cols} categories by ${rows} questions`}
            />
          )
        })}
      </div>
      <p className="size-label">
        {hover.rows && hover.cols ? `${hover.cols} categories × ${hover.rows} questions each` : 'Hover to choose a board size'}
      </p>
    </div>
  )
}

// The board editor: category names, a points box per row, and a slot per question.
// Empty slots are dashed with a plus. Drag a question onto another slot to move or swap.
function BoardEditor({ board, onCategory, onRowPoints, onOpen, onMove, onResize }: {
  board: BoardDraft
  onCategory: (col: number, name: string) => void
  onRowPoints: (row: number, points: number) => void
  onOpen: (index: number) => void
  onMove: (from: number, to: number) => void
  onResize: () => void
}) {
  const cols = board.categories.length
  const rows = board.rowPoints.length
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState<number | null>(null)

  return (
    <div className="board-edit">
      <div className="be-toolbar">
        <span className="muted small">{cols} categories × {rows} questions each</span>
        <button className="btn-ghost small-btn" onClick={onResize}>Resize board</button>
      </div>
      <div className="be-grid" style={{ gridTemplateColumns: `96px repeat(${cols}, minmax(130px, 1fr))` }}>
        <div className="be-corner">Points</div>
        {board.categories.map((name, c) => (
          <input key={`cat-${c}`} className="input flat be-cat" value={name} maxLength={30}
            placeholder={`Category ${c + 1}`} aria-label={`Category ${c + 1}`}
            onChange={(e) => onCategory(c, e.target.value)} />
        ))}
        {board.rowPoints.map((pts, r) => (
          <Fragment key={`row-${r}`}>
            <input key={`pts-${pts}`} className="input flat be-pts" type="number" min={1} max={MAX_POINTS} defaultValue={pts}
              aria-label={`Points for question row ${r + 1}`}
              onBlur={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v !== pts) onRowPoints(r, v) }}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
            {board.categories.map((_, c) => {
              const index = r * cols + c
              const cell = board.cells[index]
              const where = board.categories[c] || `category ${c + 1}`
              return (
                <button
                  key={`cell-${index}`}
                  type="button"
                  draggable={!!cell}
                  className={[
                    'be-cell',
                    cell ? 'filled' : 'empty-slot',
                    dragOver === index ? 'drag-over' : '',
                    dragFrom === index ? 'dragging' : '',
                  ].join(' ')}
                  aria-label={cell ? `Edit the ${cell.points} point question in ${where}` : `Add a question to ${where}`}
                  onClick={() => onOpen(index)}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', String(index))
                    e.dataTransfer.effectAllowed = 'move'
                    setDragFrom(index)
                  }}
                  onDragEnd={() => { setDragFrom(null); setDragOver(null) }}
                  onDragOver={(e) => { if (dragFrom !== null) { e.preventDefault(); setDragOver(index) } }}
                  onDragLeave={() => setDragOver((cur) => (cur === index ? null : cur))}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (dragFrom !== null && dragFrom !== index) onMove(dragFrom, index)
                    setDragFrom(null)
                    setDragOver(null)
                  }}
                >
                  {cell ? (
                    <>
                      <span className="be-points">{cell.points}</span>
                      <span className="be-prompt">{cell.prompt || 'No question text yet'}</span>
                    </>
                  ) : (
                    <span className="be-add" aria-hidden="true">+</span>
                  )}
                </button>
              )
            })}
          </Fragment>
        ))}
      </div>
    </div>
  )
}

// Edit one board question. Changes apply straight away.
function CellDialog({ cell, onPatch, onRemove, onDuplicate, onClose }: {
  cell: Question
  onPatch: (patch: Partial<Question>) => void
  onRemove: () => void
  onDuplicate: () => void
  onClose: () => void
}) {
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label="Edit question" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <strong>Edit question</strong>
          <button className="btn small-btn" onClick={onClose}>Done</button>
        </div>
        <div className="dialog-body">
          <div className="dialog-fields">
            <label className="field">
              <span>Question</span>
              <input className="input" value={cell.prompt} maxLength={500} placeholder="Type the question"
                onChange={(e) => onPatch({ prompt: e.target.value })} />
            </label>
            <label className="field">
              <span>Image URL (optional)</span>
              <input className="input" value={cell.imageUrl}
                onChange={(e) => onPatch({ imageUrl: e.target.value.trim() })} />
            </label>
            <label className="field">
              <span>Answer (only you see this)</span>
              <input className="input" value={cell.answer} maxLength={200}
                onChange={(e) => onPatch({ answer: e.target.value })} />
            </label>
            <label className="field">
              <span>Points</span>
              <input className="input" type="number" min={1} max={MAX_POINTS} value={cell.points}
                onChange={(e) => onPatch({ points: clampPoints(Number(e.target.value)) })} />
            </label>
            <div className="dialog-actions">
              <button className="btn small-btn" onClick={onDuplicate}>Duplicate</button>
              <button className="btn-danger small-btn" onClick={onRemove}>Remove question</button>
            </div>
          </div>
          <div className="dialog-preview">
            <QuestionPreview prompt={cell.prompt} imageUrl={cell.imageUrl}
              onPromptChange={(text) => onPatch({ prompt: text })} />
          </div>
        </div>
      </div>
    </div>
  )
}
