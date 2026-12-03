import { FormEvent, useEffect, useRef, useState } from 'react'
import { BoardGrid, Chat, LoadingImage, PlayerList } from './components'
import { connect, listRooms, PublicRoom, RelayMessage } from './lib/relay'
import { ChatLine, ChatScope, QuizState, ScoreRow } from './lib/types'
import { clearExpiredKicks, isKicked, markKicked } from './lib/kicked'
import { cleanRoomCode, cleanText } from './lib/sanitize'

const SESSION_KEY = 'xquizit.player.v4'
const CHAT_LIMIT = 200
const REFRESH_MS = 15000

// via "menu": picked from Open rooms, so the room password applies.
// via "link": a direct link or a typed code, which needs no password.
type Creds = { code: string; name: string; password: string; via: 'menu' | 'link' }
type Result = { correct: boolean; points: number; partial: boolean } | null
type Phase = 'browse' | 'connecting' | 'in-room' | 'closed'
type Tab = 'stage' | 'players' | 'chat'
type ChatAccess = { open: boolean; reason: string; channel: ChatScope }
const OPEN_CHAT: ChatAccess = { open: true, reason: '', channel: 'all' }

function loadSaved(): Partial<Creds> | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY)
    return raw ? (JSON.parse(raw) as Partial<Creds>) : null
  } catch {
    return null
  }
}

export function Player({ initialCode }: { initialCode: string }) {
  const saved = loadSaved()
  const [name, setName] = useState(saved?.name ?? '')
  const [codeInput, setCodeInput] = useState(initialCode)
  const [rooms, setRooms] = useState<PublicRoom[] | null>(null)
  const [roomsError, setRoomsError] = useState('')
  const [picked, setPicked] = useState<PublicRoom | null>(null)
  const [menuPassword, setMenuPassword] = useState('')
  const [phase, setPhaseState] = useState<Phase>('browse')
  const phaseRef = useRef<Phase>('browse')
  const [error, setError] = useState('')
  const [quiz, setQuiz] = useState<QuizState | null>(null)
  const [answer, setAnswer] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [result, setResult] = useState<Result>(null)
  const [closedReason, setClosedReason] = useState('')
  const [chat, setChat] = useState<ChatLine[]>([])
  const [tab, setTab] = useState<Tab>('stage')
  const [chatAccess, setChatAccess] = useState<ChatAccess>(OPEN_CHAT)
  const ws = useRef<WebSocket | null>(null)
  const lastIndex = useRef<number>(-2)
  const endedByHost = useRef(false)
  const creds = useRef<Creds>({ code: '', name: '', password: '', via: 'link' })

  useEffect(() => () => ws.current?.close(1000, 'left'), [])
  useEffect(() => {
    clearExpiredKicks()
    const timer = setInterval(() => clearExpiredKicks(), 60 * 60 * 1000)
    return () => clearInterval(timer)
  }, [])

  // Open rooms list, refreshed while the browser is showing
  useEffect(() => {
    if (initialCode) return
    refreshRooms()
    const timer = window.setInterval(refreshRooms, REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [])

  async function refreshRooms() {
    try {
      setRooms(await listRooms())
      setRoomsError('')
    } catch (err) {
      setRoomsError(err instanceof Error ? err.message : 'Could not load open rooms.')
    }
  }

  function setPhase(p: Phase) {
    phaseRef.current = p
    setPhaseState(p)
  }

  function connectRoom(next: Creds) {
    const playerName = cleanText(next.name, 24)
    const roomCode = cleanRoomCode(next.code)
    if (roomCode && isKicked(roomCode)) {
      setError('The host removed you from this room. You can try again later.')
      return
    }
    if (!playerName) {
      setError('Enter your name first.')
      return
    }
    if (!roomCode) {
      setError('Enter the room code.')
      return
    }
    const c: Creds = { ...next, name: playerName, code: roomCode }
    creds.current = c
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(c))

    setError('')
    setResult(null)
    setSubmitted(false)
    setQuiz(null)
    setChat([])
    setClosedReason('')
    setTab('stage')
    setChatAccess(OPEN_CHAT)
    endedByHost.current = false
    lastIndex.current = -2
    setPhase('connecting')

    ws.current?.close(1000, 'rejoin')
    const socket = connect(
      roomCode,
      false,
      (m) => {
        if (ws.current === socket) handle(m)
      },
      () => {
        if (ws.current !== socket) return // an older connection closing after a rejoin
        ws.current = null
        const current = phaseRef.current
        if (current === 'connecting') {
          setClosedReason('Could not reach that room. Check the code, and that the host has it open.')
          setPhase('closed')
        } else if (current === 'in-room') {
          setClosedReason(endedByHost.current ? 'The host closed the room.' : 'You were disconnected from the room.')
          setPhase('closed')
        }
      },
    )
    ws.current = socket
  }

  function handle(m: RelayMessage) {
    if (m.type === 'welcome') {
      ws.current?.send(JSON.stringify({
        type: 'join_request',
        name: creds.current.name,
        password: creds.current.password,
        via: creds.current.via,
      }))
      return
    }

    if (m.type === 'join_result') {
      if (m.ok === true) {
        setPhase('in-room')
        if (Array.isArray(m.chat)) setChat(m.chat as ChatLine[])
        if (m.state) applyState(m.state as QuizState)
      } else {
        if (m.kicked === true) markKicked(creds.current.code)
        setError(String(m.error ?? 'Could not join the room.'))
        setPhase('browse')
        ws.current?.close(1000, 'rejected')
      }
      return
    }

    if (m.type === 'state') {
      applyState(m as unknown as QuizState)
      return
    }

    if (m.type === 'kicked') {
      markKicked(creds.current.code)
      setError('The host removed you from this room.')
      setPhase('browse')
      return
    }

    if (m.type === 'chat') {
      const line: ChatLine = { name: String(m.name ?? ''), text: String(m.text ?? ''), system: Boolean(m.system) }
      setChat((prev) => [...prev, line].slice(-CHAT_LIMIT))
      return
    }

    if (m.type === 'chat_access') {
      setChatAccess({
        open: Boolean(m.open),
        reason: String(m.reason ?? ''),
        channel: (m.channel as ChatScope) ?? 'all',
      })
      return
    }

    if (m.type === 'reset') {
      setSubmitted(false)
      setResult(null)
      return
    }

    if (m.type === 'result') {
      setResult({ correct: Boolean(m.correct), points: Number(m.points ?? 0), partial: Boolean(m.partial) })
      return
    }

    if (m.type === 'ended') endedByHost.current = true
  }

  function applyState(state: QuizState) {
    if (state.status === 'ended') endedByHost.current = true
    if (state.index !== lastIndex.current) {
      lastIndex.current = state.index
      setSubmitted(false)
      setResult(null)
      setAnswer('')
    }
    setQuiz(state)
  }

  function submitAnswer(e: FormEvent) {
    e.preventDefault()
    if (submitted || !answer.trim()) return
    ws.current?.send(JSON.stringify({ type: 'answer', text: cleanText(answer, 300) }))
    setSubmitted(true)
  }

  function sendChat(text: string) {
    const clean = cleanText(text, 200)
    if (!clean) return
    ws.current?.send(JSON.stringify({ type: 'chat', text: clean }))
  }

  function leave() {
    ws.current?.close(1000, 'left')
    ws.current = null
    sessionStorage.removeItem(SESSION_KEY)
    setQuiz(null)
    setChat([])
    setPicked(null)
    setMenuPassword('')
    setError('')
    setPhase('browse')
    refreshRooms()
  }

  // Joining from the Open rooms list
  function joinPicked() {
    if (!picked) return
    if (picked.passwordProtected && !menuPassword) {
      setError('This room needs its password.')
      return
    }
    connectRoom({
      code: picked.code,
      name,
      password: picked.passwordProtected ? menuPassword : '',
      via: 'menu',
    })
  }

  function joinByCode(e: FormEvent) {
    e.preventDefault()
    connectRoom({ code: codeInput, name, password: '', via: 'link' })
  }

  function joinLink() {
    connectRoom({ code: initialCode, name, password: '', via: 'link' })
  }

  // Browser: pick a room, or join by link or code
  if (phase === 'browse' || phase === 'connecting') {
    const busy = phase === 'connecting'
    return (
      <div className="browse">
        <section className="card browse-name">
          <label className="field">
            <span>Your name</span>
            <input className="input" placeholder="Name shown to the host and other players" maxLength={24}
              value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {error && <p className="error">{error}</p>}
        </section>

        {initialCode ? (
          <section className="card narrow">
            <h2>Join room <span className="room-code">{initialCode}</span></h2>
            <p className="muted">Direct links don't need a password.</p>
            <div className="actions">
              <button className="btn" disabled={busy} onClick={joinLink}>{busy ? 'Joining…' : 'Join room'}</button>
            </div>
          </section>
        ) : (
          <div className="browse-grid">
            <section className="card">
              <div className="row-between">
                <h2>Open rooms</h2>
                <button className="btn-ghost small-btn" onClick={refreshRooms}>Refresh</button>
              </div>
              {roomsError && <p className="error small">{roomsError}</p>}
              {rooms === null && !roomsError && <p className="muted">Loading…</p>}
              {rooms && rooms.length === 0 && (
                <p className="muted">No open rooms right now. Ask the host for a link or code.</p>
              )}
              <ul className="room-list">
                {(rooms ?? []).map((r) => (
                  <li key={r.code}>
                    <button
                      className={`room-row ${picked?.code === r.code ? 'on' : ''}`}
                      onClick={() => { setPicked(r); setMenuPassword(''); setError('') }}
                    >
                      <span className="rname">{r.title}</span>
                      <span className="muted small">
                        {r.players} online{r.passwordProtected ? ' · password' : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {picked && (
                <div className="picked stack">
                  <strong>{picked.title}</strong>
                  {picked.passwordProtected && (
                    <input className="input" type="password" placeholder="Room password" value={menuPassword}
                      onChange={(e) => setMenuPassword(e.target.value)} />
                  )}
                  <button className="btn" disabled={busy} onClick={joinPicked}>
                    {busy ? 'Joining…' : `Join ${picked.title}`}
                  </button>
                </div>
              )}
            </section>

            <section className="card">
              <h2>Have a code?</h2>
              <p className="muted">Enter the code from the host. Codes don't need a password.</p>
              <form className="stack" onSubmit={joinByCode}>
                <input className="input" placeholder="Room code" value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))} autoCapitalize="characters" />
                <button className="btn" type="submit" disabled={busy}>Join room</button>
              </form>
            </section>
          </div>
        )}
      </div>
    )
  }

  if (phase === 'closed') {
    return (
      <section className="card narrow">
        <h2>Disconnected</h2>
        <p className="muted">{closedReason}</p>
        <div className="actions">
          <button className="btn" onClick={() => connectRoom(creds.current)}>Rejoin</button>
          <button className="btn-ghost" onClick={leave}>Back to rooms</button>
        </div>
      </section>
    )
  }

  const me = creds.current.name
  const scores: ScoreRow[] = quiz?.scores ?? []
  const title = quiz?.quizTitle || 'Quiz'
  const myScore = scores.find((s) => s.name === me)?.score ?? 0

  let stage: JSX.Element
  if (!quiz || quiz.status === 'lobby') {
    stage = (
      <div className="stage-card center">
        <h2>You're in</h2>
        <p className="muted">Waiting for the host to start. Keep this page open.</p>
      </div>
    )
  } else if (quiz.status === 'question') {
    stage = (
      <div className="stage-card">
        <div className="stage-meta">Question {quiz.index + 1} of {quiz.total} · {quiz.points} pts</div>
        <h2 className="stage-prompt">{quiz.prompt}</h2>
        {quiz.imageUrl && <LoadingImage key={quiz.imageUrl} className="stage-image" src={quiz.imageUrl} />}

        {!submitted ? (
          <form className="answer-form" onSubmit={submitAnswer}>
            <input className="input" placeholder="Type your answer" maxLength={300} value={answer}
              onChange={(e) => setAnswer(e.target.value)} autoFocus />
            <button className="btn" type="submit" disabled={!answer.trim()}>Submit</button>
          </form>
        ) : (
          <p className="notice">Answer sent{result ? '' : ', waiting for the host to mark it'}.</p>
        )}

        {result && (
          <p className={result.correct ? 'result good' : 'result bad'}>
            {result.partial ? `Partial credit: +${result.points} points` : result.correct ? `Correct! +${result.points} points` : 'Not this time.'}
          </p>
        )}
      </div>
    )
  } else if (quiz.status === 'board') {
    stage = (
      <div className="stage-card">
        <div className="stage-meta">Board · the host is picking a question</div>
        {quiz.board && <BoardGrid board={quiz.board} />}
      </div>
    )
  } else if (quiz.status === 'review') {
    stage = (
      <div className="stage-card">
        <h2>Results</h2>
        <p className="muted">Time to answer, and points awarded for correct answers.</p>
        <ol className="review-list">
          {(quiz.review ?? []).map((row, i) => (
            <li key={row.name} className={row.name === me ? 'me' : ''}>
              <span className="rank">{i + 1}</span>
              <span className="pname">{row.name}</span>
              <span className="muted">{(row.ms / 1000).toFixed(2)}s</span>
              <strong>+{row.points}</strong>
            </li>
          ))}
        </ol>
        {(quiz.review ?? []).length === 0 && <p className="muted">No correct answers this question.</p>}
      </div>
    )
  } else if (quiz.status === 'scores') {
    stage = (
      <div className="stage-card">
        <h2>Scores</h2>
        <p className="muted">The next question starts soon.</p>
        <Leaderboard scores={scores} me={me} />
      </div>
    )
  } else {
    stage = (
      <div className="stage-card">
        <h2>Quiz over</h2>
        <p className="muted">Thanks for playing.</p>
        <Leaderboard scores={scores} me={me} />
        <button className="btn-ghost" onClick={leave}>Leave room</button>
      </div>
    )
  }

  return (
    <div className="board player-board">
      <div className="topbar">
        <div className="top-title">
          <strong>{title}</strong>
          <span className="pill">{quiz ? (quiz.status === 'question' ? `Question ${quiz.index + 1} of ${quiz.total}` : quiz.status === 'review' ? 'results' : quiz.status) : 'Waiting'}</span>
        </div>
        <div className="top-room">
          <span className="muted small">You are</span>
          <strong>{me}</strong>
          <span className="pill">{myScore} pts</span>
        </div>
        <div className="top-controls">
          <button className="btn-ghost" onClick={leave}>Leave</button>
        </div>
      </div>

      <div className="columns">
        <div className={`pane pane-players ${tab === 'players' ? 'active' : ''}`}>
          <PlayerList scores={scores} me={me} />
        </div>
        <main className={`pane pane-stage stage ${tab === 'stage' ? 'active' : ''}`}>{stage}</main>
        <div className={`pane pane-chat ${tab === 'chat' ? 'active' : ''}`}>
          {!chatAccess.open && <p className="chat-note">{chatAccess.reason}</p>}
          {chatAccess.open && chatAccess.channel !== 'all' && (
            <p className="chat-note">
              {chatAccess.channel === 'answered' ? 'Chatting with players who have been marked' : 'Chatting with players still answering'}
            </p>
          )}
          <Chat lines={chat} onSend={chatAccess.open ? sendChat : undefined} me={me} />
        </div>
      </div>

      <nav className="mobile-tabs" aria-label="Game sections">
        <button className={tab === 'stage' ? 'on' : ''} onClick={() => setTab('stage')}>Question</button>
        <button className={tab === 'players' ? 'on' : ''} onClick={() => setTab('players')}>
          Players <span className="count">{scores.length}</span>
        </button>
        <button className={tab === 'chat' ? 'on' : ''} onClick={() => setTab('chat')}>Chat</button>
      </nav>
    </div>
  )
}

function Leaderboard({ scores, me }: { scores: ScoreRow[]; me: string }) {
  return (
    <ol className="leaderboard">
      {scores.slice(0, 10).map((row, i) => (
        <li key={row.name} className={row.name === me ? 'me' : ''}>
          <span className="rank">{i + 1}</span>
          <span className="pname">{row.name}</span>
          <strong>{row.score}</strong>
        </li>
      ))}
    </ol>
  )
}
