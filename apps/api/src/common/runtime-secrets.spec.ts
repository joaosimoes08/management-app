import { strict as assert } from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import { KeycloakAdminService } from '../settings/keycloak-admin.service';
import { allowsDevFallback, assertNoPlaceholderSecrets, isPlaceholderSecret, isProductionLike, placeholderSecrets } from './runtime-secrets';

describe('dev fallback gate', () => {
  it('allows dev fallbacks only for development and test', () => {
    assert.equal(allowsDevFallback({ NODE_ENV: 'development' }), true);
    assert.equal(allowsDevFallback({ NODE_ENV: 'test' }), true);
    for (const value of ['production', 'staging', 'prod', 'Production', 'developmnet']) assert.equal(allowsDevFallback({ NODE_ENV: value }, { localTarget: true }), false, value);
  });

  it('allows an unset NODE_ENV only for the local default target', () => {
    assert.equal(allowsDevFallback({}, { localTarget: true }), true);
    assert.equal(allowsDevFallback({}, { localTarget: false }), false);
    assert.equal(allowsDevFallback({ NODE_ENV: '' }), false);
  });

  it('treats every set NODE_ENV other than development/test as production-like', () => {
    assert.equal(isProductionLike({ NODE_ENV: 'production' }), true);
    assert.equal(isProductionLike({ NODE_ENV: 'staging' }), true);
    assert.equal(isProductionLike({ NODE_ENV: 'test' }), false);
    assert.equal(isProductionLike({}), false);
  });
});

describe('placeholder secrets', () => {
  it('recognises the shipped placeholders', () => {
    for (const value of ['change-me-local', 'change-me-settings-admin-secret', 'CHANGE-ME', ' change-me-x ', 'keycloak-local-password']) assert.equal(isPlaceholderSecret(value), true, value);
    for (const value of ['', undefined, null, 'a1b2c3d4e5f6', 'not-change-me']) assert.equal(isPlaceholderSecret(value), false, String(value));
  });

  it('reports placeholder names, never values, from DATABASE_URL and the Keycloak admin secret', () => {
    assert.deepEqual(placeholderSecrets({ DATABASE_URL: 'postgresql://simoes:change-me-local@postgres:5432/simoes', KEYCLOAK_ADMIN_CLIENT_SECRET: 'change-me-settings-admin-secret' }), ['DATABASE_URL (password)', 'KEYCLOAK_ADMIN_CLIENT_SECRET']);
    assert.deepEqual(placeholderSecrets({ DATABASE_URL: 'postgresql://simoes:9f3e1a@postgres:5432/simoes', KEYCLOAK_ADMIN_CLIENT_SECRET: '4b2d7c' }), []);
  });

  it('refuses to start production-like with a placeholder, and the error carries no secret value', () => {
    const env = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://simoes:change-me-local@postgres:5432/simoes', KEYCLOAK_ADMIN_CLIENT_SECRET: 'change-me-settings-admin-secret' };
    assert.throws(() => assertNoPlaceholderSecrets(env), (error: Error) => /DATABASE_URL \(password\), KEYCLOAK_ADMIN_CLIENT_SECRET/.test(error.message) && !error.message.includes('change-me-local'));
    assert.throws(() => assertNoPlaceholderSecrets({ ...env, NODE_ENV: 'staging' }));
  });

  it('starts with real secrets in production and with placeholders in local development', () => {
    assert.doesNotThrow(() => assertNoPlaceholderSecrets({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://simoes:9f3e1a@postgres:5432/simoes', KEYCLOAK_ADMIN_CLIENT_SECRET: '4b2d7c' }));
    assert.doesNotThrow(() => assertNoPlaceholderSecrets({ DATABASE_URL: 'postgresql://simoes:change-me-local@localhost:5432/simoes' }));
    assert.doesNotThrow(() => assertNoPlaceholderSecrets({ NODE_ENV: 'development', KEYCLOAK_ADMIN_CLIENT_SECRET: 'change-me-settings-admin-secret' }));
  });
});

describe('KeycloakAdminService configuration', () => {
  const keys = ['NODE_ENV', 'KEYCLOAK_ADMIN_URL', 'KEYCLOAK_ADMIN_CLIENT_ID', 'KEYCLOAK_ADMIN_CLIENT_SECRET'] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const setEnv = (values: Partial<Record<(typeof keys)[number], string>>) => { for (const key of keys) { if (values[key] === undefined) delete process.env[key]; else process.env[key] = values[key]; } };
  afterEach(() => setEnv(saved as never));
  const service = () => new KeycloakAdminService({ record: async () => undefined } as never) as any;
  const notConfigured = (error: unknown) => error instanceof ServiceUnavailableException && (error.getResponse() as { code: string }).code === 'KEYCLOAK_ADMIN_NOT_CONFIGURED';

  it('uses no dev defaults for a non-development NODE_ENV such as staging', () => {
    setEnv({ NODE_ENV: 'staging' });
    assert.throws(() => service().assertConfigured(), notConfigured);
    assert.equal(service().clientSecret, '');
  });

  it('does not send the dev secret to an explicit Keycloak URL when NODE_ENV is unset', () => {
    setEnv({ KEYCLOAK_ADMIN_URL: 'https://keycloak.example' });
    assert.equal(service().clientSecret, '');
    assert.throws(() => service().assertConfigured(), notConfigured);
  });

  it('keeps the local dev defaults when NODE_ENV and KEYCLOAK_ADMIN_URL are both unset', () => {
    setEnv({});
    assert.equal(service().baseUrl, 'http://localhost:8080');
    assert.doesNotThrow(() => service().assertConfigured());
  });

  it('rejects a placeholder client secret in production', () => {
    setEnv({ NODE_ENV: 'production', KEYCLOAK_ADMIN_URL: 'https://keycloak.example', KEYCLOAK_ADMIN_CLIENT_ID: 'simoes-settings-admin', KEYCLOAK_ADMIN_CLIENT_SECRET: 'change-me-settings-admin-secret' });
    assert.throws(() => service().assertConfigured(), notConfigured);
    setEnv({ NODE_ENV: 'production', KEYCLOAK_ADMIN_URL: 'https://keycloak.example', KEYCLOAK_ADMIN_CLIENT_ID: 'simoes-settings-admin', KEYCLOAK_ADMIN_CLIENT_SECRET: '4b2d7c9e' });
    assert.doesNotThrow(() => service().assertConfigured());
  });
});
