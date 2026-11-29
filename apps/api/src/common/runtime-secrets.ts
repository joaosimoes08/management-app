type Env = Record<string, string | undefined>;

/**
 * Local-development fallbacks (built-in dev URLs, client ids and secrets) are only allowed when NODE_ENV says so.
 * Anything else, including `staging`, `prod` or a typo, is treated like production and fails closed.
 * An unset NODE_ENV is allowed only when the caller confirms it is talking to the local default target.
 */
export function allowsDevFallback(env: Env = process.env, { localTarget = false }: { localTarget?: boolean } = {}) {
  const value = env.NODE_ENV?.trim();
  if (value === 'development' || value === 'test') return true;
  return !value && localTarget;
}

/** True outside development/test, where shipped placeholder secrets must never be accepted. */
export function isProductionLike(env: Env = process.env) {
  const value = env.NODE_ENV?.trim();
  return value !== 'development' && value !== 'test' && Boolean(value);
}

/** Placeholder values shipped in docker-compose.yml and .env.example (`deploy.sh` replaces them on install). */
export function isPlaceholderSecret(value: string | undefined | null) {
  if (!value) return false;
  const text = value.trim().toLowerCase();
  return text.startsWith('change-me') || text === 'keycloak-local-password';
}

function databasePassword(url: string | undefined) {
  if (!url) return undefined;
  try { return decodeURIComponent(new URL(url).password); } catch { return undefined; }
}

/** Names of configured secrets that still hold a shipped placeholder. Values are never returned. */
export function placeholderSecrets(env: Env = process.env) {
  const checks: Array<[string, string | undefined]> = [
    ['DATABASE_URL (password)', databasePassword(env.DATABASE_URL)],
    ['KEYCLOAK_ADMIN_CLIENT_SECRET', env.KEYCLOAK_ADMIN_CLIENT_SECRET],
  ];
  return checks.filter(([, value]) => isPlaceholderSecret(value)).map(([name]) => name);
}

/** Refuses to start a production-like API with a placeholder secret (e.g. `docker compose up` without `deploy.sh`). */
export function assertNoPlaceholderSecrets(env: Env = process.env) {
  if (!isProductionLike(env)) return;
  const names = placeholderSecrets(env);
  if (names.length) throw new Error(`Refusing to start: placeholder secret values are set for ${names.join(', ')}. Replace them (deploy.sh generates them) before running with NODE_ENV=${env.NODE_ENV}.`);
}
