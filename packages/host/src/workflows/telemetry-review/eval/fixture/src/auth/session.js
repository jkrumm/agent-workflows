export function verify(token, secret) {
  if (!token) return null
  return secret.check(token) ? { user: token.split('.')[0] } : null
}
