import type { BoardState, BoardTile } from './lib/types'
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


// The Jeopardy-style grid: categories across, rows of tiles down
export function BoardGrid({ board, onPick }: { board: BoardState; onPick?: (index: number) => void }) {
  const cols = board.categories.length
  const rows = board.tiles.reduce((max, t) => Math.max(max, t.row + 1), 0)
  const grid: (BoardTile | undefined)[][] = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => undefined as BoardTile | undefined),
  )
  for (const tile of board.tiles) grid[tile.row][tile.col] = tile
  return (
    <div className="board-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(110px, 1fr))` }}>
      {board.categories.map((name, ci) => (
        <div className="bg-head" key={`h-${ci}`}>{name}</div>
      ))}
      {grid.flatMap((row, r) =>
        row.map((tile, ci) => {
          if (!tile) return <div className="bg-tile empty" key={`e-${r}-${ci}`} />
          return (
            <button
              key={`t-${tile.index}`}
              className={`bg-tile ${tile.used ? 'used' : ''}`}
              disabled={tile.used || !onPick}
              onClick={() => onPick?.(tile.index)}
              aria-label={`${board.categories[tile.col]} for ${tile.points} points`}
            >
              {tile.used ? '' : tile.points}
            </button>
          )
        }),
      )}
    </div>
  )
}
