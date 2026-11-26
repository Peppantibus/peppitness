const tokenPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const sharePattern = new RegExp(`^#/condivisa/(${tokenPattern})(/accedi)?$`, 'i')

export function parseProgramShareHash(hash: string) {
  if (hash !== '#/condivisa' && !hash.startsWith('#/condivisa/')) return null
  const match = sharePattern.exec(hash)
  return { token: match?.[1] ?? null, login: Boolean(match?.[2]) }
}

export function programShareHash(token: string, login = false) {
  return `#/condivisa/${token}${login ? '/accedi' : ''}`
}
