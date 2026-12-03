export type Log = Pick<Console, 'info' | 'warn' | 'error'>

export function errorLabel(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError'
  const code = 'code' in error ? String(error.code) : ''
  return /^[a-zA-Z0-9_-]{1,60}$/.test(code) ? code : error.name
}

