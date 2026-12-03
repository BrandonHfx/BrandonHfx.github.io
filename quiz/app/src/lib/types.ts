// Shared types for the quiz. The host's browser is the source of truth for all of these.

export type Question = {
  id: string
  prompt: string
  imageUrl: string
  points: number
  answer: string // host-only; never sent to players
  category?: string // board mode: the category name
  col?: number // board mode: column (category) index
  row?: number // board mode: row index
}

// The board editor's state: categories across, point rows down. Cells are row-major
// (index = row * categories.length + col); null means no question in that cell.
export type BoardDraft = {
  categories: string[]
  rowPoints: number[]
  cells: (Question | null)[]
}

export type ScoreRow = { name: string; score: number; online: boolean }

// One row of the results screen: a player who was marked correct or partial
export type ReviewRow = { name: string; ms: number; points: number }

// 'board' is the Jeopardy-style grid between questions (board mode only)
export type QuizStatus = 'lobby' | 'board' | 'question' | 'review' | 'scores' | 'ended'

// One tile on the board. index points into the quiz's question list.
export type BoardTile = { index: number; col: number; row: number; points: number; used: boolean }

export type BoardState = { categories: string[]; tiles: BoardTile[] }

// What a player sees of the current question. Never includes the answer.
export type QuizState = {
  quizTitle: string
  status: QuizStatus
  index: number
  total: number
  prompt: string
  imageUrl: string
  points: number
  scores: ScoreRow[]
  board?: BoardState
  review?: ReviewRow[] // filled while status is 'review'
}

// 'all' is everyone. During a question, players are either 'answered' (marked
// correct or wrong) or 'waiting' (not marked yet).
export type ChatScope = 'all' | 'answered' | 'waiting'

// 'on': everyone chats. 'after-answer': only players marked for this question can chat.
// 'off': nobody can chat.
export type ChatMode = 'on' | 'after-answer' | 'off'

export type ChatLine = {
  name: string
  text: string
  system?: boolean
  scope?: ChatScope | 'host' // 'host': only the host sees the line
  kick?: { name: string; silent: boolean; lifted: boolean } // a removal the host can undo
}
