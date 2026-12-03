export type Question = {
  id: string
  prompt: string
  imageUrl: string
  points: number
  answer: string // kept on the host's device only; never sent to players
}

export type ScoreRow = { name: string; score: number }

export type QuizStatus = 'lobby' | 'question' | 'scores' | 'ended'

// What players receive from the host
export type QuizState = {
  status: QuizStatus
  index: number
  total: number
  prompt: string
  imageUrl: string
  points: number
  scores: ScoreRow[]
}
