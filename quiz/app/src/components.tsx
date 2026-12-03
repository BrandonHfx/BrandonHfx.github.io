import { FormEvent, useEffect, useRef, useState } from 'react'
import { ChatLine, ScoreRow } from './lib/types'

export function PlayerList({ scores, me }: { scores: ScoreRow[]; me?: string }) {
  return (
    <div className="panel players">
      <div className="panel-head">Players <span className="count">{scores.length}</span></div>
      {scores.length === 0 && <p className="muted small pad">No one has joined yet.</p>}
      <ol className="player-list">
        {scores.map((row, i) => (
          <li key={row.name} className={row.name === me ? 'me' : ''}>
            <span className="rank">{i + 1}</span>
            <span className={`dot ${row.online ? 'on' : 'off'}`} />
            <span className="pname">{row.name}</span>
            <strong className="pscore">{row.score}</strong>
          </li>
        ))}
      </ol>
    </div>
  )
}

export function Chat({
  lines,
  onSend,
  me,
}: {
  lines: ChatLine[]
  onSend?: (text: string) => void
  me?: string
}) {
  const [text, setText] = useState('')
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines.length])

  function submit(e: FormEvent) {
    e.preventDefault()
    const clean = text.trim()
    if (!clean || !onSend) return
    onSend(clean)
    setText('')
  }

  return (
    <div className="panel chat">
      <div className="panel-head">Chat</div>
      <div className="chat-lines" ref={listRef}>
        {lines.length === 0 && <p className="muted small pad">Messages appear here.</p>}
        {lines.map((line, i) =>
          line.system ? (
            <p key={i} className="chat-system">{line.text}</p>
          ) : (
            <p key={i} className="chat-line">
              <strong className={line.name === me ? 'mine' : ''}>{line.name}</strong> {line.text}
            </p>
          ),
        )}
      </div>
      {onSend && (
        <form className="chat-form" onSubmit={submit}>
          <input className="input flat" placeholder="Say something" maxLength={200} value={text}
            onChange={(e) => setText(e.target.value)} />
        </form>
      )}
    </div>
  )
}
