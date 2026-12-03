import { useEffect, useReducer, useRef, useState } from 'react'
import { BoardGrid, Chat, PlayerList } from './components'
import { connect, publishRoom, randomCode, RelayMessage, unpublishRoom } from './lib/relay'
import { cleanImageUrl, downloadQuizFile, MAX_QUESTIONS, newId, parseQuizFile } from './lib/quizFile'
import { BoardState, ChatLine, ChatMode, ChatScope, Question, QuizState, QuizStatus, ScoreRow } from './lib/types'

const DRAFT_KEY = 'xquizit.draft.v3'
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

// classic: questions in order. board: a Jeopardy-style grid by category.
export type Format = 'classic' | 'board'

type Draft = { title: string; questions: Question[] }
type Entry = { name: string; score: number; online: boolean; socket: string }
type Answer = { name: string; text: string; decision: null | 'correct' | 'wrong'; awarded: number }

// The open room. Kept in a ref so relay messages always see the current values.
type Live = {
  ws: WebSocket | null
  code: string
  title: string
  access: Access
  chatMode: ChatMode
  mode: Format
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
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Draft
      return { title: parsed.title ?? '', questions: Array.isArray(parsed.questions) ? parsed.questions : [] }
    }
  } catch {
    // fall through to an empty draft
  }
  return { title: '', questions: [] }
}

function send(L: Live, message: object) {
  if (L.ws && L.ws.readyState === WebSocket.OPEN) L.ws.send(JSON.stringify(message))
}

function scoresOf(L: Live): ScoreRow[] {
  return [...L.players.values()]
    .map((p) => ({ name: p.name, score: p.score, online: p.online }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
}

function onlineCount(L: Live): number {
  return [...L.players.values()].filter((p) => p.online).length
}

// The board as players see it: categories in the order the questions first use them
function boardOf(L: Live): BoardState {
  const categories: string[] = []
  const tiles = L.questions.map((q, index) => {
    const name = (q.category ?? '').trim() || 'General'
    let col = categories.indexOf(name)
    if (col < 0) {
      categories.push(name)
      col = categories.length - 1
    }
    return { index, col, points: q.points, used: L.used.has(index) }
  })
  return { categories, tiles }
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

type ChatAccess = { open: boolean; reason: string; channel: ChatScope }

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
    const existing = L.players.get(name)
    if (existing?.online) {
      send(L, { type: 'join_result', to: from, ok: false, error: 'Someone in the room already has that name.' })
      return
    }
    L.players.set(name, existing
      ? { ...existing, online: true, socket: from }
      : { name, score: 0, online: true, socket: from })
    L.owners.set(from, name)
    send(L, { type: 'join_result', to: from, ok: true, name, state: stateMessage(L), chat: L.chat.filter((l) => visibleTo(L, l, name)).slice(-50) })
    addChat(L, { name: '', text: `${name} ${existing ? 'rejoined' : 'joined'}`, system: true, scope: 'all' })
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
      addChat(L, { name: '', text: `${name} left`, system: true })
      publishListing(L)
      notify()
    }
    return
  }

  if (m.type === 'answer') {
    const name = L.owners.get(from)
    if (!name || L.status !== 'question') return
    if (L.answers.some((a) => a.name === name)) return // one answer per player per question
    L.answers.push({ name, text: String(m.text ?? '').slice(0, 300), decision: null, awarded: 0 })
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

function decide(L: Live, answer: Answer, decision: 'correct' | 'wrong', notify: () => void) {
  const p = L.players.get(answer.name)
  if (!p) return
  const points = decision === 'correct' ? (L.questions[L.index]?.points ?? 0) : 0
  p.score += points - answer.awarded // undo an earlier decision, then apply this one
  answer.decision = decision
  answer.awarded = points
  if (p.online) send(L, { type: 'result', to: p.socket, correct: decision === 'correct', points })
  broadcastState(L)
  syncChatAccess(L)
  notify()
}

function statusLabel(L: Live): string {
  if (L.status === 'lobby') return 'Waiting to start'
  if (L.status === 'question') return `Question ${L.index + 1} of ${L.questions.length}`
  if (L.status === 'scores') return 'Scores'
  if (L.status === 'board') return 'Pick a question'
  return 'Ended'
}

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
function QuestionPreview({ prompt, imageUrl }: { prompt: string; imageUrl: string }) {
  const image = cleanImageUrl(imageUrl)
  const text = prompt.trim() || 'Your question appears here'
  // Changing the text or image remounts the preview so the entrance animation replays
  const key = `${image}|${text}`
  return (
    <div className="preview-wrap">
      <span className="preview-label">Preview</span>
      <div key={key} className={`qpreview ${image ? 'has-image' : 'text-only'}`}>
        {image && <img className="qpreview-image" src={image} alt="" />}
        <div className="qpreview-box">{text}</div>
      </div>
    </div>
  )
}

function roomLink(code: string): string {
  return `${window.location.origin}${window.location.pathname}?room=${code}`
}

export function Host() {
  const [draft, setDraft] = useState<Draft>(loadDraft)
  const [access, setAccess] = useState<Access>('public-password')
  const [chatMode, setChatMode] = useState<ChatMode>('on')
  const [format, setFormat] = useState<Format>('classic')
  const [hostScope, setHostScope] = useState<ChatScope>('all')
  const [password, setPassword] = useState('')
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

  // Editor actions
  function setTitle(title: string) {
    setDraft((d) => ({ ...d, title }))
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

  async function importFile(file: File) {
    try {
      const parsed = parseQuizFile(await file.text())
      const room = MAX_QUESTIONS - draft.questions.length
      const added = parsed.questions.slice(0, Math.max(0, room))
      setDraft((d) => ({
        title: d.title.trim() ? d.title : parsed.title,
        questions: [...d.questions, ...added],
      }))
      setError('')
      setNotice(`Imported ${added.length} question${added.length === 1 ? '' : 's'}.`)
    } catch (err) {
      setNotice('')
      setError(err instanceof Error ? err.message : 'Could not import that file.')
    } finally {
      if (importInput.current) importInput.current.value = ''
    }
  }

  // Room actions
  function openRoom() {
    if (draft.questions.length === 0) {
      setError('Add at least one question first.')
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
      mode: format,
      used: new Set<number>(),
      password: access === 'public-password' ? password : '',
      ready: false,
      closed: false,
      questions: draft.questions.map((q) => ({ ...q })),
      status: 'lobby',
      index: -1,
      answers: [],
      players: new Map(),
      owners: new Map(),
      chat: [],
      timer: null,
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
    broadcastState(L)
    syncChatAccess(L)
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
    const count = draft.questions.length
    return (
      <div className="editor">
        <header className="editor-head">
          <input className="title-input" placeholder="Untitled quiz" value={draft.title}
            onChange={(e) => setTitle(e.target.value)} maxLength={80} aria-label="Quiz title" />
          <div className="toolbar">
            <button className="btn-ghost" onClick={() => importInput.current?.click()}>Import</button>
            <button className="btn-ghost" disabled={count === 0} onClick={() => downloadQuizFile(draft.title, draft.questions)}>
              Export
            </button>
            <button className="btn-ghost" disabled={count === 0}
              onClick={() => { if (confirm('Remove every question from this quiz?')) setDraft((d) => ({ ...d, questions: [] })) }}>
              Clear
            </button>
            <input ref={importInput} type="file" accept="application/json,.json" hidden
              onChange={(e) => { const f = e.target.files?.[0]; if (f) importFile(f) }} />
          </div>
        </header>

        {(notice || error) && (
          <p className={error ? 'banner bad' : 'banner good'}>{error || notice}</p>
        )}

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
                <input className="input flat qcategory" placeholder="Category (board mode)" value={q.category ?? ''} maxLength={30}
                  onChange={(e) => patchQuestion(q.id, { category: e.target.value })} />
                <input className="qprompt" placeholder="Type the question" value={q.prompt} maxLength={500}
                  onChange={(e) => patchQuestion(q.id, { prompt: e.target.value })} />
                <div className="qfields">
                  <input className="input flat" placeholder="Image URL (optional)" value={q.imageUrl}
                    onChange={(e) => patchQuestion(q.id, { imageUrl: e.target.value.trim() })} />
                  <input className="input flat" placeholder="Answer (only you see this)" value={q.answer} maxLength={200}
                    onChange={(e) => patchQuestion(q.id, { answer: e.target.value })} />
                  <label className="points">
                    <span>Points</span>
                    <input className="input flat" type="number" min={1} max={100} value={q.points}
                      onChange={(e) => patchQuestion(q.id, { points: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })} />
                  </label>
                </div>
                <QuestionPreview prompt={q.prompt} imageUrl={q.imageUrl} />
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

        <footer className="editor-foot">
          <div className="foot-info">
            <div className="small">{count} question{count === 1 ? '' : 's'} · {draft.questions.reduce((s, q) => s + q.points, 0)} points total</div>
            <div className="muted small">{ACCESS_HELP[access]}</div>
          </div>
          <div className="foot-open">
            <select className="input" value={access} onChange={(e) => setAccess(e.target.value as Access)} aria-label="Room type">
              {(Object.keys(ACCESS_LABEL) as Access[]).map((a) => (
                <option key={a} value={a}>{ACCESS_LABEL[a]}</option>
              ))}
            </select>
            <select className="input" value={format} onChange={(e) => setFormat(e.target.value as Format)} aria-label="Format">
              <option value="classic">Format: classic</option>
              <option value="board">Format: board</option>
            </select>
            <select className="input" value={chatMode} onChange={(e) => setChatMode(e.target.value as ChatMode)} aria-label="Chat">
              <option value="on">Chat: on for everyone</option>
              <option value="after-answer">Chat: after answer only</option>
              <option value="off">Chat: off</option>
            </select>
            {access === 'public-password' && (
              <input className="input" type="password" placeholder="Room password (4+ characters)" value={password}
                onChange={(e) => setPassword(e.target.value)} />
            )}
            <button className="btn" disabled={count === 0} onClick={openRoom}>Open room</button>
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
          ) : (L.status === 'question' || L.status === 'scores') ? (
            <button className="btn" onClick={backToBoard}>Back to board</button>
          ) : null}
          <button className="btn-ghost" disabled={L.status === 'ended'} onClick={() => setStatus('scores')}>Scores</button>
          <button className="btn-ghost" disabled={L.status === 'ended'} onClick={() => setStatus('ended')}>End</button>
          <button className="btn-danger" onClick={closeRoom}>Close</button>
        </div>
      </div>

      <div className="columns">
        <PlayerList scores={scores} />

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
              {cleanImageUrl(current.imageUrl) && <img className="stage-image" src={cleanImageUrl(current.imageUrl)} alt="" />}
              <p className="answer-key">Answer: <strong>{current.answer || 'not set'}</strong></p>

              <h3>Answers <span className="count">{L.answers.length}</span></h3>
              {L.answers.length === 0 && <p className="muted">Waiting for answers.</p>}
              <ul className="answer-list">
                {L.answers.map((a) => (
                  <li key={a.name} className={a.decision ? `decided-${a.decision}` : ''}>
                    <div className="answer-text"><strong>{a.name}</strong> {a.text || <em className="muted">(blank)</em>}</div>
                    <div className="answer-actions">
                      <button className="btn-ghost small-btn" onClick={() => decide(L, a, 'correct', bump)}>Correct</button>
                      <button className="btn-ghost small-btn" onClick={() => decide(L, a, 'wrong', bump)}>Wrong</button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {L.status === 'board' && (
            <div className="stage-card">
              <div className="stage-meta">Board · click a tile to ask it</div>
              <BoardGrid board={boardOf(L)} onPick={openTile} />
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
          <Chat lines={hostLines} onSend={hostChat} me="Host" />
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
