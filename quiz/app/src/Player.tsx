import { FormEvent, useEffect, useRef, useState } from 'react'
import { connect, RelayMessage } from './lib/relay'
import { QuizState, ScoreRow } from './lib/types'

const SESSION_KEY = 'quiz.player.v2'

type Saved = { code: string; name: string; password: string }
type Result = { correct: boolean; points: number } | null

function loadSaved(): Saved | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY)
    return raw ? (JSON.parse(raw) as Saved) : null
  } catch {
    return null
  }
}

type Props = { initialCode: string }

export function Player({ initialCode }: Props) {
  const saved = loadSaved()
  const [code, setCode] = useState(initialCode || saved?.code || '')
  const [name, setName] = useState(saved?.name ?? '')
  const [password, setPassword] = useState(saved?.password ?? '')
  const [phase, setPhaseState] = useState<'join' | 'connecting' | 'in-room' | 'closed'>('join')
  const phaseRef = useRef(phase)
  const setPhase = (p: typeof phase) => {
    phaseRef.current = p
    setPhaseState(p)
  }
  const [error, setError] = useState('')
  const [quiz, setQuiz] = useState<QuizState | null>(null)
  const [answer, setAnswer] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [result, setResult] = useState<Result>(null)
  const [closedReason, setClosedReason] = useState('')
  const ws = useRef<WebSocket | null>(null)
  const lastIndex = useRef<number>(-2)
  const endedByHost = useRef(false)
  const credentials = useRef({ code: '', name: '', password: '' })

  useEffect(() => () => ws.current?.close(1000, 'left'), [])

  function join(e?: FormEvent) {
    e?.preventDefault()
    const roomCode = code.trim().toUpperCase()
    const playerName = name.trim()
    if (!roomCode || !playerName || !password) {
      setError('Enter the room code, a name and the room password.')
      return
    }
    setError('')
    setResult(null)
    setSubmitted(false)
    setQuiz(null)
    setClosedReason('')
    endedByHost.current = false
    lastIndex.current = -2
    credentials.current = { code: roomCode, name: playerName, password }
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ code: roomCode, name: playerName, password }))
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
        name: credentials.current.name,
        password: credentials.current.password,
      }))
      return
    }

    if (m.type === 'join_result') {
      if (m.ok === true) {
        setPhase('in-room')
        if (m.state) applyState(m.state as QuizState)
      } else {
        setError(String(m.error ?? 'Could not join the room.'))
        setPhase('join')
        ws.current?.close(1000, 'rejected')
      }
      return
    }

    if (m.type === 'state') {
      applyState(m as unknown as QuizState)
      return
    }

    if (m.type === 'result') {
      setResult({ correct: Boolean(m.correct), points: Number(m.points ?? 0) })
      return
    }

    if (m.type === 'ended') {
      endedByHost.current = true
    }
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

  function submit(e: FormEvent) {
    e.preventDefault()
    if (submitted || !answer.trim()) return
    ws.current?.send(JSON.stringify({ type: 'answer', text: answer.trim() }))
    setSubmitted(true)
  }

  function leave() {
    ws.current?.close(1000, 'left')
    sessionStorage.removeItem(SESSION_KEY)
    setPhase('join')
    setQuiz(null)
  }

  if (phase === 'join' || phase === 'connecting') {
    return (
      <section className="card narrow">
        <h2>Join a quiz</h2>
        <form className="stack" onSubmit={join}>
          <input className="input" placeholder="Room code" value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())} autoCapitalize="characters" />
          <input className="input" placeholder="Your name" maxLength={24} value={name}
            onChange={(e) => setName(e.target.value)} />
          <input className="input" type="password" placeholder="Room password" value={password}
            onChange={(e) => setPassword(e.target.value)} />
          {error && <p className="error">{error}</p>}
          <button className="btn" type="submit" disabled={phase === 'connecting'}>
            {phase === 'connecting' ? 'Joining…' : 'Join'}
          </button>
        </form>
      </section>
    )
  }

  if (phase === 'closed') {
    return (
      <section className="card narrow">
        <h2>Disconnected</h2>
        <p className="muted">{closedReason}</p>
        <div className="actions">
          <button className="btn" onClick={() => join()}>Rejoin</button>
          <button className="btn-ghost" onClick={leave}>Back</button>
        </div>
      </section>
    )
  }

  // In the room
  if (!quiz || quiz.status === 'lobby') {
    return (
      <section className="card narrow">
        <h2>You're in</h2>
        <p className="muted">Waiting for the host to start. Keep this page open.</p>
        <button className="btn-ghost" onClick={leave}>Leave</button>
      </section>
    )
  }

  if (quiz.status === 'question') {
    return (
      <div className="stack">
        <section className="card">
          <h2>Question {quiz.index + 1} of {quiz.total}</h2>
          <p className="prompt">{quiz.prompt}</p>
          {quiz.imageUrl && <img className="question-image" src={quiz.imageUrl} alt="" />}
          <p className="muted small">{quiz.points} points</p>

          {!submitted ? (
            <form className="stack" onSubmit={submit}>
              <input className="input" placeholder="Your answer" maxLength={300} value={answer}
                onChange={(e) => setAnswer(e.target.value)} autoFocus />
              <button className="btn" type="submit" disabled={!answer.trim()}>Submit answer</button>
            </form>
          ) : (
            <p className="notice">Answer sent. {result ? '' : 'Waiting for the host to mark it.'}</p>
          )}

          {result && (
            <p className={result.correct ? 'result good' : 'result bad'}>
              {result.correct ? `Correct! +${result.points} points` : 'Not this time.'}
            </p>
          )}
        </section>
        <Scoreboard scores={quiz.scores} me={credentials.current.name} />
      </div>
    )
  }

  if (quiz.status === 'scores') {
    return (
      <div className="stack">
        <section className="card">
          <h2>Scores</h2>
          <p className="muted">The next question will start soon.</p>
        </section>
        <Scoreboard scores={quiz.scores} me={credentials.current.name} />
      </div>
    )
  }

  return (
    <div className="stack">
      <section className="card">
        <h2>Quiz over</h2>
        <p className="muted">Thanks for playing.</p>
        <button className="btn-ghost" onClick={leave}>Leave room</button>
      </section>
      <Scoreboard scores={quiz.scores} me={credentials.current.name} />
    </div>
  )
}

function Scoreboard({ scores, me }: { scores: ScoreRow[]; me: string }) {
  return (
    <section className="card">
      <h3>Leaderboard</h3>
      <ol className="score-list">
        {scores.map((row) => (
          <li key={row.name} className={row.name === me ? 'me' : ''}>
            <span>{row.name}</span>
            <strong>{row.score}</strong>
          </li>
        ))}
      </ol>
    </section>
  )
}
