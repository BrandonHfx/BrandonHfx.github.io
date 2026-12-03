// Shared types for the quiz. The host's browser is the source of truth for all of these.

export type Question = {
  id: string
  prompt: string
  imageUrl: string
  points: number
  answer: string // host-only; never sent to players
  category?: string // used by board mode; blank means "General"
}

export type ScoreRow = { name: string; score: number; online: boolean }

// 'board' is the Jeopardy-style grid between questions (board mode only)
export type QuizStatus = 'lobby' | 'board' | 'question' | 'scores' | 'ended'

// One tile on the board. index points into the quiz's question list.
export type BoardTile = { index: number; col: number; points: number; used: boolean }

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
  scope?: ChatScope
}
