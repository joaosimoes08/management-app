import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { PrismaClient } from '@simoes/database';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { AuthGuard } from '../src/auth/auth.guard';
import { IS_PUBLIC_KEY } from '../src/auth/public.decorator';
import { KeycloakAdminService } from '../src/settings/keycloak-admin.service';

// Metrics templates over HTTP (real RolesGuard, real controller): the role gate on every /v1/metrics write endpoint,
// and a device override set by a NETWORK_OPERATOR surviving propagation of a new template version.
const databaseUrl = process.env.DATABASE_URL ?? '';
if (!/[_-]test(?:\?|$)/i.test(databaseUrl)) throw new Error('Integration tests require an isolated DATABASE_URL whose database name ends in _test.');
process.env.NOTIFICATION_DELIVERY_DISABLED = 'true';
process.env.SCHEDULED_REPORTS_DISABLED = 'true';

const prisma = new PrismaClient();
const ROLES = ['ADMIN', 'NETWORK_OPERATOR', 'SYSTEMS_OPERATOR', 'STORAGE_OPERATOR', 'AUDITOR', 'READ_ONLY'] as const;
type Role = (typeof ROLES)[number];
const userId = (index: number) => `b8000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`;
const personas = ROLES.map((role, index) => ({ role, id: userId(index), username: `metrics-roles-${role.toLowerCase().replace(/_/g, '-')}` }));
const persona = (role: Role) => personas.find((entry) => entry.role === role)!.username;
const siteId = 'b8000000-0000-4000-8000-000000000001';
const deviceId = 'b8000000-0000-4000-8000-000000000002';
const groupId = 'b8000000-0000-4000-8000-000000000003';
const NAME = 'IT roles ';

const definition = (threshold: number) => ({
  items: [{ key: 'roles.cpu', name: 'CPU', oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.8', valueType: 'GAUGE', unit: '%', intervalMinutes: 5, retentionDays: 7 }],
  rules: [{ key: 'roles.cpu_high', name: 'CPU high', itemKey: 'roles.cpu', function: 'AVG', windowMinutes: 15, operator: 'GT', threshold, severity: 'WARNING' }],
});

class HeaderAuthGuard implements CanActivate {
  private readonly reflector = new Reflector();
  async canActivate(context: ExecutionContext) {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()])) return true;
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined>; user?: unknown }>();
    const username = request.headers['x-test-user'];
    if (!username) throw new UnauthorizedException();
    const user = await prisma.user.findUnique({ where: { username }, include: { roles: true } });
    if (!user) throw new UnauthorizedException();
    request.user = { id: user.id, externalId: user.externalId, username: user.username, roles: user.roles.map((entry) => entry.role) };
    return true;
  }
}

let app: NestFastifyApplication;
let keyringDirectory: string;
let originalKeyringFile: string | undefined;
const request = (method: string, url: string, who: string, payload?: unknown) => app.inject({
  method: method as never, url: `/api/v1/metrics${url}`,
  headers: { 'x-test-user': who, ...(payload ? { 'content-type': 'application/json' } : {}) },
  payload: payload ? JSON.stringify(payload) : undefined,
});
const body = (response: { body: string }) => JSON.parse(response.body);

async function cleanup() {
  const userIds = personas.map((entry) => entry.id);
  await prisma.metricTemplateLink.deleteMany({ where: { deviceId } });
  await prisma.metricItem.deleteMany({ where: { deviceId } });
  await prisma.metricTemplate.deleteMany({ where: { builtInKey: null, name: { startsWith: NAME } } });
  await prisma.infrastructurePermission.deleteMany({ where: { groupId } });
  await prisma.accessGroup.deleteMany({ where: { id: groupId } });
  await prisma.device.deleteMany({ where: { id: deviceId } });
  await prisma.site.deleteMany({ where: { id: siteId } });
  await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

before(async () => {
  originalKeyringFile = process.env.SNMP_KEYRING_FILE;
  keyringDirectory = await mkdtemp(join(tmpdir(), 'metric-roles-test-'));
  await writeFile(join(keyringDirectory, 'keyring.json'), JSON.stringify({ activeKeyId: 'roles-test', keys: { 'roles-test': randomBytes(32).toString('base64') } }), { mode: 0o600 });
  process.env.SNMP_KEYRING_FILE = join(keyringDirectory, 'keyring.json');
  await prisma.$connect();
  await cleanup();
  for (const entry of personas) await prisma.user.create({ data: { id: entry.id, externalId: `it-${entry.username}`, username: entry.username, roles: { create: { role: entry.role } } } });
  await prisma.site.create({ data: { id: siteId, name: 'IT Metrics Roles', code: 'IT-METRICS-ROLES' } });
  await prisma.device.create({ data: { id: deviceId, name: 'metrics-roles-switch', type: 'SWITCH', siteId } });
  await prisma.snmpDeviceConfig.create({ data: { deviceId, enabled: true, intervalMinutes: 5 } });
  // Every non-admin persona has READ + UPDATE on the site, so a 403 below comes from the role gate, not from scope.
  await prisma.accessGroup.create({ data: { id: groupId, name: 'IT Metrics Roles writers' } });
  await prisma.accessGroupMember.createMany({ data: personas.filter((entry) => entry.role !== 'ADMIN').map((entry) => ({ groupId, userId: entry.id })) });
  await prisma.accessGroupSite.create({ data: { groupId, siteId } });
  await prisma.accessGroupSitePermission.createMany({ data: [{ groupId, siteId, permission: 'READ' }, { groupId, siteId, permission: 'UPDATE' }] });
  await prisma.infrastructurePermission.createMany({ data: [{ groupId, scopeType: 'SITE', scopeId: siteId, permission: 'READ' }, { groupId, scopeType: 'SITE', scopeId: siteId, permission: 'UPDATE' }] });

  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AuthGuard).useClass(HeaderAuthGuard)
    .overrideProvider(KeycloakAdminService).useValue({})
    .compile();
  app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await configureApp(app, { swagger: false });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

after(async () => {
  await app?.close();
  await cleanup();
  await prisma.$disconnect();
  if (originalKeyringFile === undefined) delete process.env.SNMP_KEYRING_FILE; else process.env.SNMP_KEYRING_FILE = originalKeyringFile;
  await rm(keyringDirectory, { recursive: true, force: true });
});

const ADMIN_ONLY: Role[] = ['ADMIN'];
const LINKERS: Role[] = ['ADMIN', 'NETWORK_OPERATOR'];
const READERS: Role[] = ['ADMIN', 'NETWORK_OPERATOR', 'AUDITOR', 'READ_ONLY'];

test('template create, update, clone, delete and propagate are ADMIN only; every other role gets 403 and changes nothing', async () => {
  const created = await request('POST', '/templates', persona('ADMIN'), { name: `${NAME}gate`, definition: definition(90) });
  assert.equal(created.statusCode, 201, created.body);
  const template = body(created);
  for (const role of ROLES.filter((entry) => !ADMIN_ONLY.includes(entry))) {
    const who = persona(role);
    const calls = [
      await request('POST', '/templates', who, { name: `${NAME}by ${role}`, definition: definition(90) }),
      await request('PUT', `/templates/${template.id}`, who, { expectedVersion: 1, expectedRevision: template.revision, name: `${NAME}renamed by ${role}` }),
      await request('POST', `/templates/${template.id}/clone`, who, { name: `${NAME}clone by ${role}` }),
      await request('DELETE', `/templates/${template.id}`, who),
      await request('POST', `/templates/${template.id}/propagate`, who, { expectedVersion: 1 }),
    ];
    assert.deepEqual(calls.map((response) => response.statusCode), [403, 403, 403, 403, 403], `${role}: create, update, clone, delete, propagate`);
    // Reads stay open to the controller's read roles (NETWORK_OPERATOR, AUDITOR, READ_ONLY besides ADMIN).
    assert.equal((await request('GET', `/templates/${template.id}`, who)).statusCode, READERS.includes(role) ? 200 : 403, `${role}: read`);
  }
  const after = await prisma.metricTemplate.findMany({ where: { name: { startsWith: NAME } } });
  assert.deepEqual(after.map((row) => [row.name, row.currentVersion, row.revision]), [[`${NAME}gate`, 1, template.revision]], 'denied calls left no trace');

  const admin = persona('ADMIN');
  const updated = await request('PUT', `/templates/${template.id}`, admin, { expectedVersion: 1, expectedRevision: template.revision, description: 'admin edit' });
  assert.equal(updated.statusCode, 200, updated.body);
  const cloned = await request('POST', `/templates/${template.id}/clone`, admin, { name: `${NAME}gate copy` });
  assert.equal(cloned.statusCode, 201, cloned.body);
  const propagated = await request('POST', `/templates/${template.id}/propagate`, admin, { expectedVersion: 1 });
  assert.equal(propagated.statusCode, 201, propagated.body);
  assert.equal((await request('DELETE', `/templates/${body(cloned).id}`, admin)).statusCode, 200);
  assert.equal((await request('DELETE', `/templates/${template.id}`, admin)).statusCode, 200);
});

test('link, unlink and device item/rule overrides are ADMIN and NETWORK_OPERATOR; every other role gets 403', async () => {
  const template = body(await request('POST', '/templates', persona('ADMIN'), { name: `${NAME}links`, definition: definition(90) }));
  for (const role of ROLES.filter((entry) => !LINKERS.includes(entry))) {
    const who = persona(role);
    const calls = [
      await request('POST', `/templates/${template.id}/links`, who, { deviceIds: [deviceId] }),
      await request('DELETE', `/templates/${template.id}/links/${deviceId}`, who),
      await request('PATCH', `/devices/${deviceId}/items/roles.cpu`, who, { intervalMinutes: 10 }),
      await request('PATCH', `/devices/${deviceId}/rules/roles.cpu_high`, who, { threshold: 80 }),
    ];
    assert.deepEqual(calls.map((response) => response.statusCode), [403, 403, 403, 403], `${role}: link, unlink, item override, rule override`);
  }
  assert.equal(await prisma.metricTemplateLink.count({ where: { deviceId } }), 0, 'denied link calls created nothing');

  for (const role of LINKERS) {
    const who = persona(role);
    const linked = await request('POST', `/templates/${template.id}/links`, who, { deviceIds: [deviceId] });
    assert.equal(linked.statusCode, 201, `${role}: ${linked.body}`);
    assert.equal(body(linked).results[0].status, 'LINKED', `${role}: ${linked.body}`);
    const item = await request('PATCH', `/devices/${deviceId}/items/roles.cpu`, who, { intervalMinutes: 10 });
    assert.equal(item.statusCode, 200, `${role}: ${item.body}`);
    const rule = await request('PATCH', `/devices/${deviceId}/rules/roles.cpu_high`, who, { threshold: 80 });
    assert.equal(rule.statusCode, 200, `${role}: ${rule.body}`);
    const unlinked = await request('DELETE', `/templates/${template.id}/links/${deviceId}`, who);
    assert.equal(unlinked.statusCode, 200, `${role}: ${unlinked.body}`);
  }
  assert.equal(await prisma.metricTemplateLink.count({ where: { deviceId } }), 0);
  await prisma.metricItem.deleteMany({ where: { deviceId } });
  assert.equal((await request('DELETE', `/templates/${template.id}`, persona('ADMIN'))).statusCode, 200);
});

test('a NETWORK_OPERATOR device override survives propagation of a new template version', async () => {
  const admin = persona('ADMIN');
  const operator = persona('NETWORK_OPERATOR');
  const template = body(await request('POST', '/templates', admin, { name: `${NAME}propagation`, definition: definition(90) }));
  assert.equal((await request('POST', `/templates/${template.id}/links`, operator, { deviceIds: [deviceId] })).statusCode, 201);
  assert.equal((await request('PATCH', `/devices/${deviceId}/rules/roles.cpu_high`, operator, { threshold: 80 })).statusCode, 200);
  assert.equal((await request('PATCH', `/devices/${deviceId}/items/roles.cpu`, operator, { intervalMinutes: 10 })).statusCode, 200);

  // v2: the template changes the rule's threshold (overridden on the device) and its severity (not overridden).
  const v2 = { ...definition(95), rules: [{ ...definition(95).rules[0], severity: 'HIGH' }] };
  const saved = await request('PUT', `/templates/${template.id}`, admin, { expectedVersion: 1, expectedRevision: template.revision, definition: v2, changeNote: 'v2' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(body(saved).currentVersion, 2);
  const propagated = await request('POST', `/templates/${template.id}/propagate`, admin, { expectedVersion: 2 });
  assert.equal(propagated.statusCode, 201, propagated.body);
  assert.equal(body(propagated).results[0].status, 'APPLIED', propagated.body);

  const link = await prisma.metricTemplateLink.findFirstOrThrow({ where: { templateId: template.id, deviceId } });
  assert.equal(link.appliedVersion, 2);
  assert.deepEqual(link.overrides, { items: { 'roles.cpu': { intervalMinutes: 10 } }, rules: { 'roles.cpu_high': { threshold: 80 } } });
  const rule = await prisma.metricAlertRule.findUniqueOrThrow({ where: { deviceId_key: { deviceId, key: 'roles.cpu_high' } } });
  assert.equal(rule.threshold, 80, 'the device override wins over the new template threshold');
  assert.equal(rule.severity, 'HIGH', 'non-overridden fields follow the new version');
  const item = await prisma.metricItem.findUniqueOrThrow({ where: { deviceId_key: { deviceId, key: 'roles.cpu' } } });
  assert.equal(item.intervalMinutes, 10, 'the item override survives too');

  // The device view reports the same.
  const view = body(await request('GET', `/devices/${deviceId}`, operator));
  assert.equal(view.links[0].appliedVersion, 2);
  assert.equal(view.links[0].outdated, false);
});
