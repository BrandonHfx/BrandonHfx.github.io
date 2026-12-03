import type { BoardState, BoardTile } from './lib/types'
import { FormEvent, useEffect, useRef, useState } from 'react'
import { ChatLine, ScoreRow } from './lib/types'

// Shows a spinning circle until the picture has loaded, then fades it in
export function LoadingImage({ src, className, wrapClassName = '' }: {
  src: string
  className: string
  wrapClassName?: string
}) {
  const [state, setState] = useState<'loading' | 'done' | 'error'>('loading')
  return (
    <div className={`img-loader ${wrapClassName} ${state === 'loading' ? 'is-loading' : ''}`}>
      {state === 'loading' && <div className="img-spinner" role="status" aria-label="Loading image" />}
      {state !== 'error' && (
        <img
          className={className}
          src={src}
          alt=""
          style={{ opacity: state === 'done' ? 1 : 0 }}
          onLoad={() => setState('done')}
          onError={() => setState('error')}
        />
      )}
    </div>
  )
}

// A red X at the top right of a player's row. The first click arms it (it shakes and
// glows); the second click removes the player. Shift on either click keeps it silent.
function KickButton({ name, onKick }: { name: string; onKick: (name: string, silent: boolean) => void }) {
  const [armed, setArmed] = useState(false)
  const silent = useRef(false)
  return (
    <button
      className={`kick-x ${armed ? 'armed' : ''}`}
      aria-label={`Kick ${name}`}
      title={armed ? `Click again to remove ${name}` : `Remove ${name}`}
      onClick={(e) => {
        if (e.shiftKey) silent.current = true
        if (!armed) { setArmed(true); return }
        onKick(name, silent.current)
        silent.current = false
        setArmed(false)
      }}
      onMouseLeave={() => setArmed(false)}
    >
      ×
    </button>
  )
}

export function PlayerList({ scores, me, onSetScore, onKick }: {
  scores: ScoreRow[]
  me?: string
  onSetScore?: (name: string, score: number) => void
  onKick?: (name: string, silent: boolean) => void
}) {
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
            {onSetScore ? (
              <input key={`${row.name}-${row.score}`} className="input flat score-input pscore-input" type="number"
                defaultValue={row.score} aria-label={`Score for ${row.name}`}
                onBlur={(e) => {
                  const v = Number(e.target.value)
                  if (Number.isFinite(v) && v !== row.score) onSetScore(row.name, Math.round(v))
                  else e.target.value = String(row.score)
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
            ) : (
              <strong className="pscore">{row.score}</strong>
            )}
            {onKick && <KickButton name={row.name} onKick={onKick} />}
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
  onLineShiftClick,
}: {
  lines: ChatLine[]
  onSend?: (text: string) => void
  me?: string
  onLineShiftClick?: (index: number) => void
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
            <p key={i}
              className={`chat-system ${line.kick && !line.kick.lifted && onLineShiftClick ? 'kick-line' : ''}`}
              title={line.kick && !line.kick.lifted && onLineShiftClick ? 'Shift+click to let them rejoin' : undefined}
              onClick={(e) => { if (e.shiftKey && line.kick && !line.kick.lifted) onLineShiftClick?.(i) }}>
              {line.text}
            </p>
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
export function BoardGrid({ board, onPick, onRestore }: {
  board: BoardState
  onPick?: (index: number) => void
  onRestore?: (index: number) => void
}) {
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
              disabled={tile.used ? !onRestore : !onPick}
              title={tile.used && onRestore ? 'Shift+click to make this question available again' : undefined}
              onClick={(e) => {
                if (tile.used) { if (e.shiftKey) onRestore?.(tile.index); return }
                onPick?.(tile.index)
              }}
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
