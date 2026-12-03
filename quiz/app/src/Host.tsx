import { useEffect, useReducer, useRef, useState } from 'react'
import { connect, randomCode, RelayMessage } from './lib/relay'
import { Question, QuizState, QuizStatus, ScoreRow } from './lib/types'

const QUESTIONS_KEY = 'quiz.questions.v2'

type Entry = { name: string; score: number; online: boolean; socket: string }
type Answer = { name: string; text: string; decision: null | 'correct' | 'wrong'; awarded: number }

// Everything the host needs while a room is open. Kept in a ref so relay messages always see current values.
type Live = {
  ws: WebSocket | null
  code: string
  password: string
  ready: boolean
  closed: boolean
  questions: Question[]
  status: QuizStatus
  index: number
  answers: Answer[]
  players: Map<string, Entry> // keyed by player name
  owners: Map<string, string> // relay socket id -> player name
}

function loadQuestions(): Question[] {
  try {
    const raw = localStorage.getItem(QUESTIONS_KEY)
    return raw ? (JSON.parse(raw) as Question[]) : []
  } catch {
    return []
  }
}

function send(L: Live, message: object) {
  if (L.ws && L.ws.readyState === WebSocket.OPEN) L.ws.send(JSON.stringify(message))
}

function scoresOf(L: Live): ScoreRow[] {
  return [...L.players.values()]
    .map((p) => ({ name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score)
}

function stateMessage(L: Live): QuizState & { type: 'state' } {
  const q = L.questions[L.index]
  const showing = L.status === 'question' && q !== undefined
  return {
    type: 'state',
    status: L.status,
    index: L.index,
    total: L.questions.length,
    prompt: showing ? q.prompt : '',
    imageUrl: showing ? q.imageUrl : '',
    points: showing ? q.points : 0,
    scores: scoresOf(L),
  }
}

// Sending without "to" makes the relay deliver to every player
function broadcastState(L: Live) {
  send(L, stateMessage(L))
}

function handleMessage(L: Live, m: RelayMessage, notify: () => void) {
  const from = typeof m.from === 'string' ? m.from : ''

  if (m.type === 'welcome') {
    L.ready = true
    notify()
    return
  }

  if (m.type === 'join_request') {
    const name = String(m.name ?? '').trim().slice(0, 24)
    if (String(m.password ?? '') !== L.password) {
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
    // Rejoining with the same name keeps the score
    L.players.set(name, existing
      ? { ...existing, online: true, socket: from }
      : { name, score: 0, online: true, socket: from })
    L.owners.set(from, name)
    send(L, { type: 'join_result', to: from, ok: true, name, state: stateMessage(L) })
    notify()
    return
  }

  if (m.type === 'leave') {
    const name = L.owners.get(from)
    if (name) {
      const p = L.players.get(name)
      if (p) p.online = false
      L.owners.delete(from)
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
  }
}

function decide(L: Live, answer: Answer, decision: 'correct' | 'wrong', notify: () => void) {
  const p = L.players.get(answer.name)
  if (!p) return
  const points = decision === 'correct' ? (L.questions[L.index]?.points ?? 0) : 0
  p.score += points - answer.awarded // undo any earlier decision, then apply the new one
  answer.decision = decision
  answer.awarded = points
  if (p.online) {
    send(L, { type: 'result', to: p.socket, correct: decision === 'correct', points })
  }
  broadcastState(L)
  notify()
}

export function Host() {
  const [questions, setQuestions] = useState<Question[]>(loadQuestions)
  const [draft, setDraft] = useState({ prompt: '', imageUrl: '', points: 10, answer: '' })
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [, bump] = useReducer((n: number) => n + 1, 0)
  const live = useRef<Live | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    localStorage.setItem(QUESTIONS_KEY, JSON.stringify(questions))
  }, [questions])

  const L = live.current

  function addQuestion() {
    if (!draft.prompt.trim()) return
    const q: Question = {
      id: crypto.randomUUID(),
      prompt: draft.prompt.trim(),
      imageUrl: draft.imageUrl.trim(),
      points: Math.max(1, Math.min(100, Number(draft.points) || 1)),
      answer: draft.answer.trim(),
    }
    setQuestions((prev) => [...prev, q])
    setDraft({ prompt: '', imageUrl: '', points: draft.points, answer: '' })
  }

  function openRoom() {
    if (password.length < 4) {
      setError('Use a room password of at least 4 characters.')
      return
    }
    setError('')
    const code = randomCode()
    const room: Live = {
      ws: null,
      code,
      password,
      ready: false,
      closed: false,
      questions: questions.map((q) => ({ ...q })),
      status: 'lobby',
      index: -1,
      answers: [],
      players: new Map(),
      owners: new Map(),
    }
    live.current = room
    room.ws = connect(
      code,
      true,
      (m) => {
        if (live.current === room) handleMessage(room, m, bump)
      },
      () => {
        room.closed = true
        room.ready = false
        bump()
      },
    )
    bump()
  }

  function startNext() {
    if (!L || !L.ready) return
    const next = L.index + 1
    if (next >= L.questions.length) return
    L.status = 'question'
    L.index = next
    L.answers = []
    broadcastState(L)
    bump()
  }

  function showScores() {
    if (!L || !L.ready) return
    L.status = 'scores'
    broadcastState(L)
    bump()
  }

  function endQuiz() {
    if (!L || !L.ready) return
    L.status = 'ended'
    broadcastState(L)
    bump()
  }

  function closeRoom() {
    if (!L) return
    L.ws?.close(1000, 'host closed the room')
    L.closed = true
    L.ready = false
    bump()
  }

  function leaveLive() {
    live.current = null
    bump()
  }

  function copyLink() {
    if (!L) return
    const link = `${window.location.origin}${window.location.pathname}?room=${L.code}`
    navigator.clipboard?.writeText(link)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  // Setup screen: questions and password
  if (!L) {
    return (
      <div className="stack">
        <section className="card">
          <h2>Room password</h2>
          <p className="muted">Players need this password to join. Share the link and the password together.</p>
          <input
            className="input"
            type="password"
            placeholder="At least 4 characters"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error && <p className="error">{error}</p>}
        </section>

        <section className="card">
          <h2>Questions</h2>
          {questions.length === 0 && <p className="muted">No questions yet. Add some below.</p>}
          <ol className="question-list">
            {questions.map((q, i) => (
              <li key={q.id}>
                <div>
                  <strong>{i + 1}. {q.prompt}</strong>
                  <div className="muted small">
                    {q.points} pts{q.answer ? ` · answer: ${q.answer}` : ''}{q.imageUrl ? ' · has image' : ''}
                  </div>
                </div>
                <button className="btn-ghost" onClick={() => setQuestions((prev) => prev.filter((x) => x.id !== q.id))}>
                  Remove
                </button>
              </li>
            ))}
          </ol>

          <div className="form-grid">
            <input className="input wide" placeholder="Question or prompt" value={draft.prompt}
              onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
            <input className="input wide" placeholder="Image URL (optional)" value={draft.imageUrl}
              onChange={(e) => setDraft({ ...draft, imageUrl: e.target.value })} />
            <input className="input" placeholder="Answer (only you see this)" value={draft.answer}
              onChange={(e) => setDraft({ ...draft, answer: e.target.value })} />
            <input className="input" type="number" min={1} max={100} placeholder="Points" value={draft.points}
              onChange={(e) => setDraft({ ...draft, points: Number(e.target.value) })} />
            <button className="btn" onClick={addQuestion}>Add question</button>
          </div>
        </section>

        <div className="actions">
          <button className="btn" disabled={questions.length === 0} onClick={openRoom}>Open room</button>
        </div>
      </div>
    )
  }

  // Room closed
  if (L.closed) {
    return (
      <section className="card">
        <h2>Room closed</h2>
        <p className="muted">The connection to the room ended. Players have been disconnected.</p>
        <button className="btn" onClick={leaveLive}>Back to setup</button>
      </section>
    )
  }

  // Waiting for the relay to confirm the room
  if (!L.ready) {
    return (
      <section className="card">
        <h2>Opening room…</h2>
        <p className="muted">Connecting to the relay.</p>
      </section>
    )
  }

  const current = L.questions[L.index]
  const link = `${window.location.origin}${window.location.pathname}?room=${L.code}`
  const players = [...L.players.values()]
  const canAdvance = L.status !== 'ended' && L.index + 1 < L.questions.length

  return (
    <div className="stack">
      <section className="card room-card">
        <div>
          <p className="muted small">Room code</p>
          <div className="room-code">{L.code}</div>
        </div>
        <div className="grow">
          <p className="muted small">Share this link. Players will also need the password.</p>
          <div className="link-row">
            <input className="input" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
            <button className="btn-ghost" onClick={copyLink}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="row-between">
          <h2>Controls</h2>
          <span className="pill">{statusLabel(L)}</span>
        </div>
        <div className="actions">
          <button className="btn" disabled={!canAdvance} onClick={startNext}>
            {L.index < 0 ? 'Start first question' : 'Next question'}
          </button>
          <button className="btn-ghost" disabled={L.status === 'ended'} onClick={showScores}>Show scores</button>
          <button className="btn-ghost" disabled={L.status === 'ended'} onClick={endQuiz}>End quiz</button>
          <button className="btn-danger" onClick={closeRoom}>Close room</button>
        </div>
      </section>

      {current && L.status === 'question' && (
        <section className="card">
          <h2>Question {L.index + 1} of {L.questions.length}</h2>
          <p className="prompt">{current.prompt}</p>
          {current.imageUrl && <img className="question-image" src={current.imageUrl} alt="" />}
          <p className="muted small">Answer: <strong>{current.answer || 'not set'}</strong> · {current.points} pts</p>

          <h3>Answers</h3>
          {L.answers.length === 0 && <p className="muted">Waiting for answers.</p>}
          <ul className="answer-list">
            {L.answers.map((a) => (
              <li key={a.name} className={a.decision ? `decided-${a.decision}` : ''}>
                <div>
                  <strong>{a.name}</strong>: {a.text || <em className="muted">(blank)</em>}
                </div>
                <div className="actions tight">
                  <button className="btn-ghost" onClick={() => decide(L, a, 'correct', bump)}>Correct</button>
                  <button className="btn-ghost" onClick={() => decide(L, a, 'wrong', bump)}>Wrong</button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card">
        <h2>Players ({players.filter((p) => p.online).length} online)</h2>
        {players.length === 0 && <p className="muted">No one has joined yet.</p>}
        <ul className="score-list">
          {scoresOf(L).map((row) => {
            const p = L.players.get(row.name)
            return (
              <li key={row.name}>
                <span>
                  <span className={`dot ${p?.online ? 'on' : 'off'}`} /> {row.name}
                </span>
                <strong>{row.score}</strong>
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}

function statusLabel(L: Live): string {
  if (L.status === 'lobby') return 'Waiting to start'
  if (L.status === 'question') return `Question ${L.index + 1} of ${L.questions.length}`
  if (L.status === 'scores') return 'Showing scores'
  return 'Ended'
}
