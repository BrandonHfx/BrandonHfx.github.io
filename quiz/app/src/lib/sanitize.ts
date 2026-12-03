// Input cleanup for anything a player or host types, and for anything that arrives
// over the relay. React already escapes text on screen; this keeps control and
// invisible characters out of names, chat and room codes, and keeps room codes
// limited to the characters they are generated from.

// Control characters, bidi overrides and isolates, zero-width and BOM characters
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g

// Single-line text: no control or invisible characters, collapsed whitespace, length-limited
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

// Room codes come from this alphabet (see randomCode in relay.ts)
const CODE_CHARS = /[^ABCDEFGHJKLMNPQRSTUVWXYZ23456789]/g
const CODE_LENGTH = /^[A-HJ-NP-Z2-9]{4,10}$/

// Upper-cases and strips anything outside the room-code alphabet.
// Returns '' when nothing usable is left.
export function cleanRoomCode(value: unknown): string {
  if (typeof value !== 'string') return ''
  const code = value.toUpperCase().replace(CODE_CHARS, '').slice(0, 10)
  return CODE_LENGTH.test(code) ? code : ''
}
