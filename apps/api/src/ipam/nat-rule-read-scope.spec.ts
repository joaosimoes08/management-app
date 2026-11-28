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
