import { Question } from './types'

// Quiz files are plain JSON so they can be edited by hand or shared
export const FILE_FORMAT = 'xquizit'
export const MAX_QUESTIONS = 500

export type QuizFile = {
  format: typeof FILE_FORMAT
  version: 1
  title: string
  questions: { prompt: string; imageUrl: string; points: number; answer: string; category?: string }[]
}

export function newId(): string {
  return crypto.randomUUID()
}

export function cleanImageUrl(url: string): string {
  const trimmed = url.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : ''
}

export function buildQuizFile(title: string, questions: Question[]): QuizFile {
  return {
    format: FILE_FORMAT,
    version: 1,
    title: title.trim(),
    questions: questions.map((q) => ({
      prompt: q.prompt,
      imageUrl: q.imageUrl,
      points: q.points,
      answer: q.answer,
      category: q.category ?? '',
    })),
  }
}

export function downloadQuizFile(title: string, questions: Question[]) {
  const data = JSON.stringify(buildQuizFile(title, questions), null, 2)
  const blob = new Blob([data], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'quiz'
  a.href = url
  a.download = `${slug}.xquizit.json`
  a.click()
  URL.revokeObjectURL(url)
}

export type ParsedQuiz = { title: string; questions: Question[] }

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
  if (Array.isArray(data)) {
    items = data
  } else if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if (obj.format !== undefined && obj.format !== FILE_FORMAT) {
      throw new Error('This file is not an XQuizIt quiz.')
    }
    title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 80) : ''
    items = obj.questions
  }

  if (!Array.isArray(items)) throw new Error('No questions were found in that file.')
  if (items.length > MAX_QUESTIONS) throw new Error(`A quiz can have at most ${MAX_QUESTIONS} questions.`)

  const questions: Question[] = []
  items.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error(`Question ${i + 1} is not valid.`)
    const q = raw as Record<string, unknown>
    const prompt = typeof q.prompt === 'string' ? q.prompt.trim().slice(0, 500) : ''
    if (!prompt) throw new Error(`Question ${i + 1} needs a prompt.`)
    const points = Math.round(Number(q.points ?? 10))
    questions.push({
      id: newId(),
      prompt,
      imageUrl: cleanImageUrl(typeof q.imageUrl === 'string' ? q.imageUrl : ''),
      points: Number.isFinite(points) ? Math.max(1, Math.min(100, points)) : 10,
      answer: typeof q.answer === 'string' ? q.answer.trim().slice(0, 200) : '',
      category: typeof q.category === 'string' ? q.category.trim().slice(0, 30) : '',
    })
  })

  return { title, questions }
}
