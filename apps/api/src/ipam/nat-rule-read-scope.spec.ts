import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from '../auth/roles.guard';
import { ROLES_KEY } from '../auth/roles.decorator';
import { APPLICATION_ROLES } from '../auth/roles';
import { AccessPolicyService } from '../access/access-policy.service';
import { IpamAccessService } from './ipam-access.service';
import { IpamAdvancedService } from './ipam-advanced.service';
import { IpamController } from './ipam.controller';

// GET /api/v1/nat-rules/:id — role guard plus Site scope over every reference that ties a rule to a Site.
const READ_ROLES = ['ADMIN', 'NETWORK_OPERATOR', 'AUDITOR', 'READ_ONLY'];

describe('GET nat-rules/:id role guard', () => {
  const handler = IpamController.prototype.natRule;
  const guard = new RolesGuard(new Reflector());
  const context = (roles: string[]) => ({ getHandler: () => handler, getClass: () => IpamController, switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }) }) as unknown as ExecutionContext;

  it('declares the IPAM read roles', () => {
    assert.deepEqual(Reflect.getMetadata(ROLES_KEY, handler), READ_ROLES);
    for (const role of READ_ROLES) assert.equal(guard.canActivate(context([role])), true, role);
  });

  it('returns 403 for roles that cannot read IPAM and for no role', () => {
    for (const role of APPLICATION_ROLES.filter((item) => !READ_ROLES.includes(item))) {
      assert.throws(() => guard.canActivate(context([role])), ForbiddenException, role);
    }
    assert.throws(() => guard.canActivate(context([])), ForbiddenException);
  });
});

// Site A holds every referenced entity; the reader only has READ on Site B.
const refs = {
  siteId: { siteId: 'site-a' },
  vrfId: { vrfId: 'vrf-a' },
  sourceSubnetId: { sourceSubnetId: 'subnet-a' },
  translatedSubnetId: { translatedSubnetId: 'subnet-a' },
  sourceIpId: { sourceIpId: 'ip-a' },
  translatedIpId: { translatedIpId: 'ip-a' },
  deviceId: { deviceId: 'device-a' },
} as const;
const empty = { siteId: null, vrfId: null, sourceSubnetId: null, translatedSubnetId: null, sourceIpId: null, translatedIpId: null, deviceId: null };

function harness(rule: Record<string, string | null>, grants: { siteId: string; permissions: string[] }[]) {
  const prisma = {
    natRule: { findUnique: async () => ({ id: 'nat-1', name: 'rule', ...empty, ...rule }) },
    accessGroupMember: { findMany: async () => [{ group: { siteAssignments: grants.map((item) => ({ siteId: item.siteId, permissions: item.permissions.map((permission) => ({ permission })) })) } }] },
    site: { findUnique: async ({ where }: any) => ({ id: where.id }) },
    vrf: { findUnique: async () => ({ siteId: 'site-a' }) },
    subnet: { findUnique: async () => ({ siteId: 'site-a' }) },
    ipAddress: { findUnique: async () => ({ subnet: { siteId: 'site-a' } }) },
    device: { findUnique: async () => ({ siteId: 'site-a' }) },
  };
  const access = new IpamAccessService(prisma as never, new AccessPolicyService());
  // Called through the prototype: constructing the service would open its BullMQ (Redis) queue.
  return { getNatRule: (id: string, user: unknown) => IpamAdvancedService.prototype.getNatRule.call({ prisma, access } as never, id, user as never) };
}
const reader = { id: 'reader', externalId: 'ext', username: 'reader', roles: ['READ_ONLY'] };

describe('getNatRule Site scope', () => {
  for (const [field, rule] of Object.entries(refs)) {
    it(`hides a Site A rule linked only by ${field} from a Site B reader`, async () => {
      await assert.rejects(() => harness(rule, [{ siteId: 'site-b', permissions: ['READ'] }]).getNatRule('nat-1', reader as never), NotFoundException);
    });
    it(`returns a rule linked only by ${field} to a Site A reader`, async () => {
      const item = await harness(rule, [{ siteId: 'site-a', permissions: ['READ'] }]).getNatRule('nat-1', reader as never);
      assert.equal(item.id, 'nat-1');
    });
  }

  it('refuses a rule spanning Site A and Site B to a reader of only one of them', async () => {
    const rule = { siteId: 'site-b', translatedSubnetId: 'subnet-a' };
    await assert.rejects(() => harness(rule, [{ siteId: 'site-b', permissions: ['READ'] }]).getNatRule('nat-1', reader as never), ForbiddenException);
  });

  it('refuses a rule with no Site link to a scoped user', async () => {
    await assert.rejects(() => harness({}, [{ siteId: 'site-a', permissions: ['READ'] }]).getNatRule('nat-1', reader as never), ForbiddenException);
  });

  it('lets ADMIN read without Site grants', async () => {
    const item = await harness(refs.deviceId, []).getNatRule('nat-1', { ...reader, roles: ['ADMIN'] } as never);
    assert.equal(item.id, 'nat-1');
  });
});

describe('GET nat-rules role guard', () => {
  const handler = IpamController.prototype.natRules;
  const guard = new RolesGuard(new Reflector());
  const context = (roles: string[]) => ({ getHandler: () => handler, getClass: () => IpamController, switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u', roles } }) }) }) as unknown as ExecutionContext;

  it('declares the same IPAM read roles as the detail route', () => {
    assert.deepEqual(Reflect.getMetadata(ROLES_KEY, handler), Reflect.getMetadata(ROLES_KEY, IpamController.prototype.natRule));
    for (const role of APPLICATION_ROLES.filter((item) => !READ_ROLES.includes(item))) assert.throws(() => guard.canActivate(context([role])), ForbiddenException, role);
  });
});

// Minimal evaluator for the Prisma where shapes the list uses: AND, OR, null, { in }, nested relations.
function matches(row: any, where: any): boolean {
  return Object.entries(where).every(([key, condition]: [string, any]) => {
    if (key === 'AND') return condition.every((item: any) => matches(row, item));
    if (key === 'OR') return condition.some((item: any) => matches(row, item));
    const value = row?.[key];
    if (condition === null) return value == null;
    if (typeof condition === 'string') return value === condition;
    if ('in' in condition) return value != null && condition.in.includes(value);
    return value != null && matches(value, condition);
  });
}

describe('NAT rule list scope matches the detail route', () => {
  const sites: Record<string, string | null> = { 'vrf-a': 'site-a', 'vrf-b': 'site-b', 'subnet-a': 'site-a', 'subnet-b': 'site-b', 'subnet-none': null, 'device-a': 'site-a', 'device-b': 'site-b', 'device-none': null };
  const ipSubnet: Record<string, string> = { 'ip-a': 'subnet-a', 'ip-b': 'subnet-b', 'ip-none': 'subnet-none' };
  const rules: Record<string, Record<string, string>> = {
    ...Object.fromEntries(Object.entries(refs).map(([field, rule]) => [`a-by-${field}`, rule])),
    ...Object.fromEntries(Object.entries(refs).map(([field, rule]) => [`b-by-${field}`, Object.fromEntries(Object.entries(rule).map(([key, id]) => [key, id.replace(/-a$/, '-b')]))])),
    spanning: { siteId: 'site-b', translatedSubnetId: 'subnet-a' },
    'direct-a-ip-b': { siteId: 'site-a', sourceIpId: 'ip-b' },
    'no-site': {},
    'unsited-links': { sourceSubnetId: 'subnet-none', deviceId: 'device-none', translatedIpId: 'ip-none' },
    'a-plus-unsited': { vrfId: 'vrf-a', sourceSubnetId: 'subnet-none' },
  };
  const subnet = (id: string | null) => (id ? { id, siteId: sites[id] } : null);
  const row = (id: string): Record<string, any> => {
    const rule = { id, name: id, ...empty, ...rules[id] } as Record<string, any>;
    return {
      ...rule,
      site: rule.siteId ? { id: rule.siteId } : null,
      vrf: rule.vrfId ? { id: rule.vrfId, siteId: sites[rule.vrfId] } : null,
      sourceSubnet: subnet(rule.sourceSubnetId),
      translatedSubnet: subnet(rule.translatedSubnetId),
      sourceIp: rule.sourceIpId ? { id: rule.sourceIpId, subnet: subnet(ipSubnet[rule.sourceIpId]) } : null,
      translatedIp: rule.translatedIpId ? { id: rule.translatedIpId, subnet: subnet(ipSubnet[rule.translatedIpId]) } : null,
      device: rule.deviceId ? { id: rule.deviceId, siteId: sites[rule.deviceId] } : null,
    };
  };
  function scoped(grants: { siteId: string; permissions: string[] }[]) {
    const prisma = {
      natRule: {
        findUnique: async ({ where }: any) => (rules[where.id] ? { id: where.id, name: where.id, ...empty, ...rules[where.id] } : null),
        findMany: async ({ where }: any) => Object.keys(rules).map(row).filter((item) => matches(item, where)).map((item) => item.id).sort(),
      },
      accessGroupMember: { findMany: async () => [{ group: { siteAssignments: grants.map((item) => ({ siteId: item.siteId, permissions: item.permissions.map((permission) => ({ permission })) })) } }] },
      site: { findUnique: async ({ where }: any) => ({ id: where.id }) },
      vrf: { findUnique: async ({ where }: any) => ({ siteId: sites[where.id] }) },
      subnet: { findUnique: async ({ where }: any) => ({ siteId: sites[where.id] }) },
      ipAddress: { findUnique: async ({ where }: any) => ({ subnet: { siteId: sites[ipSubnet[where.id]] } }) },
      device: { findUnique: async ({ where }: any) => ({ siteId: sites[where.id] }) },
    };
    const self = { prisma, access: new IpamAccessService(prisma as never, new AccessPolicyService()) } as never;
    return {
      list: (user: unknown) => IpamAdvancedService.prototype.listNatRules.call(self, user as never) as unknown as Promise<string[]>,
      detailVisible: (id: string, user: unknown) => IpamAdvancedService.prototype.getNatRule.call(self, id, user as never).then(() => true, () => false),
    };
  }

  const readers: Array<[string, { siteId: string; permissions: string[] }[]]> = [['Site A', [{ siteId: 'site-a', permissions: ['READ'] }]], ['Site B', [{ siteId: 'site-b', permissions: ['READ'] }]], ['Sites A and B', [{ siteId: 'site-a', permissions: ['READ'] }, { siteId: 'site-b', permissions: ['READ'] }]]];
  for (const [label, grants] of readers) {
    it(`lists exactly the rules a ${label} reader can open by id`, async () => {
      const access = scoped(grants);
      const expected: string[] = [];
      for (const id of Object.keys(rules)) if (await access.detailVisible(id, reader)) expected.push(id);
      assert.deepEqual(await access.list(reader), expected.sort());
    });
  }

  it('a Site A reader lists rules linked to Site A by any of the 7 references, and nothing from Site B, spanning or unsited', async () => {
    const listed = await scoped([{ siteId: 'site-a', permissions: ['READ'] }]).list(reader);
    assert.deepEqual(listed, [...Object.keys(refs).map((field) => `a-by-${field}`), 'a-plus-unsited'].sort());
  });

  it('ADMIN lists every rule', async () => {
    assert.equal((await scoped([]).list({ ...reader, roles: ['ADMIN'] })).length, Object.keys(rules).length);
  });
});
