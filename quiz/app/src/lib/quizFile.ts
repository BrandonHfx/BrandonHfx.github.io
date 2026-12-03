import { BoardDraft, Question } from './types'

// Quiz files are plain JSON so they can be edited by hand or shared.
// A file holds either a list of questions (classic) or a board (board mode).
export const FILE_FORMAT = 'xquizit'
export const MAX_QUESTIONS = 500
export const MAX_CATEGORIES = 10
export const MAX_ROWS = 10
export const MAX_POINTS = 100

export type FileQuestion = { prompt: string; imageUrl: string; points: number; answer: string }
export type FileBoard = { categories: string[]; rowPoints: number[]; cells: (FileQuestion | null)[] }

export type QuizFile = {
  format: typeof FILE_FORMAT
  version: 1
  title: string
  questions?: FileQuestion[]
  board?: FileBoard
}

export function newId(): string {
  return crypto.randomUUID()
}

export function cleanImageUrl(url: string): string {
  const trimmed = url.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : ''
}

export function clampPoints(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.min(MAX_POINTS, Math.round(n))) : 10
}

function toFile(q: Question): FileQuestion {
  return { prompt: q.prompt, imageUrl: q.imageUrl, points: q.points, answer: q.answer }
}

export function buildQuizFile(title: string, questions: Question[], board?: BoardDraft): QuizFile {
  const base = { format: FILE_FORMAT as typeof FILE_FORMAT, version: 1 as const, title: title.trim() }
  if (board) {
    return {
      ...base,
      board: {
        categories: board.categories.map((c) => c.trim()),
        rowPoints: board.rowPoints,
        cells: board.cells.map((c) => (c ? toFile(c) : null)),
      },
    }
  }
  return { ...base, questions: questions.map(toFile) }
}

export function downloadQuizFile(title: string, questions: Question[], board?: BoardDraft) {
  const data = JSON.stringify(buildQuizFile(title, questions, board), null, 2)
  const blob = new Blob([data], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'quiz'
  a.href = url
  a.download = `${slug}.xquizit.json`
  a.click()
  URL.revokeObjectURL(url)
}

export type ParsedQuiz = { title: string; format: 'board' | 'classic'; questions: Question[]; board?: BoardDraft }

// Returns null when the prompt is blank
function parseQuestion(raw: unknown): Question | null {
  if (!raw || typeof raw !== 'object') return null
  const q = raw as Record<string, unknown>
  const prompt = typeof q.prompt === 'string' ? q.prompt.trim().slice(0, 500) : ''
  if (!prompt) return null
  return {
    id: newId(),
    prompt,
    imageUrl: cleanImageUrl(typeof q.imageUrl === 'string' ? q.imageUrl : ''),
    points: clampPoints(Number(q.points ?? 10)),
    answer: typeof q.answer === 'string' ? q.answer.trim().slice(0, 200) : '',
  }
}

function parseBoard(raw: unknown): BoardDraft {
  if (!raw || typeof raw !== 'object') throw new Error('The board in that file is not valid.')
  const b = raw as Record<string, unknown>
  const categories = Array.isArray(b.categories)
    ? b.categories.map((c) => (typeof c === 'string' ? c.trim().slice(0, 30) : ''))
    : []
  const rowPoints = Array.isArray(b.rowPoints) ? b.rowPoints.map((p) => clampPoints(Number(p))) : []
  const cells: unknown[] = Array.isArray(b.cells) ? b.cells : []
  if (
    categories.length === 0 || categories.length > MAX_CATEGORIES ||
    rowPoints.length === 0 || rowPoints.length > MAX_ROWS
  ) {
    throw new Error(`A board needs 1 to ${MAX_CATEGORIES} categories and 1 to ${MAX_ROWS} rows.`)
  }
  if (cells.length !== categories.length * rowPoints.length) {
    throw new Error('The cells in that board do not match its size.')
  }
  return {
    categories,
    rowPoints,
    cells: cells.map((raw) => (raw === null ? null : parseQuestion(raw))),
  }
}

// Accepts an XQuizIt file, or a bare array of questions
export function parseQuizFile(text: string): ParsedQuiz {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('That file is not valid JSON.')
  }

  let title = ''
  let items: unknown
  let boardRaw: unknown
  if (Array.isArray(data)) {
    items = data
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if (obj.format !== undefined && obj.format !== FILE_FORMAT) {
      throw new Error('This file is not an XQuizIt quiz.')
    }
    title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 80) : ''
    items = obj.questions
    boardRaw = obj.board
  }

  if (boardRaw !== undefined) return { title, format: 'board', questions: [], board: parseBoard(boardRaw) }

  if (!Array.isArray(items)) throw new Error('No questions were found in that file.')
  if (items.length > MAX_QUESTIONS) throw new Error(`A quiz can have at most ${MAX_QUESTIONS} questions.`)

  const questions: Question[] = []
  items.forEach((raw, i) => {
    const q = parseQuestion(raw)
    if (!q) throw new Error(`Question ${i + 1} needs a prompt.`)
    questions.push(q)
  })
  return { title, format: 'classic', questions }
}
