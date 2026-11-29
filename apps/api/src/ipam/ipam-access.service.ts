import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@simoes/database';
import { AuthenticatedUser } from '../auth/auth.service';
import { AccessPolicyService, IpamAction } from '../access/access-policy.service';

export type { IpamAction } from '../access/access-policy.service';
type Context = { siteId?: string | null; vrfId?: string | null; vlanId?: string | null; subnetId?: string | null };
type SiteGrant = { siteId: string; permission: string };
export type NatRuleRefs = { siteId?: string | null; vrfId?: string | null; sourceSubnetId?: string | null; translatedSubnetId?: string | null; sourceIpId?: string | null; translatedIpId?: string | null; deviceId?: string | null };

@Injectable()
export class IpamAccessService {
  constructor(private readonly prisma: PrismaClient, private readonly policy: AccessPolicyService) {}

  private async grants(user: AuthenticatedUser): Promise<SiteGrant[] | null> {
    if (user.roles.includes('ADMIN')) return null;
    if (!this.policy.hasApplicationRole(user)) return [];
    const memberships = await this.prisma.accessGroupMember.findMany({
      where: { userId: user.id },
      include: { group: { include: { siteAssignments: { include: { permissions: true } } } } },
    });
    return memberships.flatMap((membership) => membership.group.siteAssignments.flatMap((assignment) => [
      { siteId: assignment.siteId, permission: 'SITE_MEMBERSHIP' },
      ...assignment.permissions.map((permission) => ({ siteId: assignment.siteId, permission: permission.permission })),
    ]));
  }

  private siteIds(grants: SiteGrant[], action: IpamAction) {
    return [...new Set(grants.filter((grant) => (action === 'READ' && grant.permission !== 'SITE_MEMBERSHIP') || grant.permission === action).map((grant) => grant.siteId))];
  }

  async assertContext(user: AuthenticatedUser, action: IpamAction, context: Context) {
    const grants = await this.grants(user);
    if (!grants) return;
    if (this.policy.canUseIpam(user, action) && context.siteId && this.siteIds(grants, action).includes(context.siteId)) return;
    const visible = this.policy.canUseIpam(user, 'READ') && Boolean(context.siteId && this.siteIds(grants, 'READ').includes(context.siteId));
    if (!visible) throw new NotFoundException({ code: 'IPAM_RESOURCE_NOT_FOUND', message: 'Recurso IPAM não encontrado.' });
    throw new ForbiddenException({ code: 'IPAM_SCOPE_FORBIDDEN', message: 'Não tens permissão para esta operação no Site IPAM.' });
  }

  async assertSubnet(user: AuthenticatedUser, action: IpamAction, subnetId: string) {
    const subnet = await this.prisma.subnet.findUnique({ where: { id: subnetId }, select: { id: true, siteId: true, vlanId: true, vrfId: true } });
    if (!subnet) throw new NotFoundException({ code: 'SUBNET_NOT_FOUND', message: 'Subnet não encontrada.' });
    await this.assertContext(user, action, { ...subnet, subnetId: subnet.id }); return subnet;
  }
  async assertVlan(user: AuthenticatedUser, action: IpamAction, vlanId: string) {
    const vlan = await this.prisma.vlan.findUnique({ where: { id: vlanId }, select: { id: true, siteId: true } });
    if (!vlan) throw new NotFoundException({ code: 'VLAN_NOT_FOUND', message: 'VLAN não encontrada.' });
    await this.assertContext(user, action, { siteId: vlan.siteId, vlanId: vlan.id }); return vlan;
  }
  async assertVrf(user: AuthenticatedUser, action: IpamAction, vrfId: string) {
    const vrf = await this.prisma.vrf.findUnique({ where: { id: vrfId }, select: { id: true, siteId: true } });
    if (!vrf) throw new NotFoundException({ code: 'VRF_NOT_FOUND', message: 'VRF não encontrado.' });
    await this.assertContext(user, action, { siteId: vrf.siteId, vrfId: vrf.id }); return vrf;
  }
  async assertSite(user: AuthenticatedUser, action: IpamAction, siteId: string) {
    if (!await this.prisma.site.findUnique({ where: { id: siteId }, select: { id: true } })) throw new NotFoundException({ code: 'SITE_NOT_FOUND', message: 'Site não encontrado.' });
    await this.assertContext(user, action, { siteId }); return { id: siteId };
  }
  async assertIp(user: AuthenticatedUser, action: IpamAction, ipId: string) {
    const ip = await this.prisma.ipAddress.findUnique({ where: { id: ipId }, include: { subnet: { select: { id: true, siteId: true, vlanId: true, vrfId: true } } } });
    if (!ip) throw new NotFoundException({ code: 'IP_NOT_FOUND', message: 'IP não encontrado.' });
    await this.assertContext(user, action, { ...ip.subnet, subnetId: ip.subnet.id }); return ip;
  }
  async assertHost(user: AuthenticatedUser, action: IpamAction, hostId: string) {
    const host = await this.prisma.host.findUnique({ where: { id: hostId }, include: { ipAddresses: { include: { subnet: { select: { id: true, siteId: true, vlanId: true, vrfId: true } } } } } });
    if (!host) throw new NotFoundException({ code: 'HOST_NOT_FOUND', message: 'Host não encontrado.' });
    if (!host.ipAddresses.length) await this.assertContext(user, action, {});
    const contexts = host.ipAddresses.map((ip) => ({ ...ip.subnet, subnetId: ip.subnet.id }));
    let visible = false;
    for (const context of contexts) {
      try { await this.assertContext(user, 'READ', context); visible = true; } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
    }
    for (const context of contexts) {
      try { await this.assertContext(user, action, context); } catch (error) {
        if (action !== 'READ' && visible && error instanceof NotFoundException) throw new ForbiddenException({ code: 'IPAM_SCOPE_FORBIDDEN', message: 'Não tens permissão para operar em todas as subnets deste Host.' });
        throw error;
      }
    }
    return host;
  }
  /**
   * NAT rules can be linked to a Site directly or indirectly through a VRF,
   * subnets, IPs or a device. Every write must hold the permission on every
   * Site the rule touches, regardless of which link carries it.
   */
  async natRuleSiteIds(refs: NatRuleRefs) {
    const [vrf, sourceSubnet, translatedSubnet, sourceIp, translatedIp, device, site] = await Promise.all([
      refs.vrfId ? this.prisma.vrf.findUnique({ where: { id: refs.vrfId }, select: { siteId: true } }) : undefined,
      refs.sourceSubnetId ? this.prisma.subnet.findUnique({ where: { id: refs.sourceSubnetId }, select: { siteId: true } }) : undefined,
      refs.translatedSubnetId ? this.prisma.subnet.findUnique({ where: { id: refs.translatedSubnetId }, select: { siteId: true } }) : undefined,
      refs.sourceIpId ? this.prisma.ipAddress.findUnique({ where: { id: refs.sourceIpId }, select: { subnet: { select: { siteId: true } } } }) : undefined,
      refs.translatedIpId ? this.prisma.ipAddress.findUnique({ where: { id: refs.translatedIpId }, select: { subnet: { select: { siteId: true } } } }) : undefined,
      refs.deviceId ? this.prisma.device.findUnique({ where: { id: refs.deviceId }, select: { siteId: true } }) : undefined,
      refs.siteId ? this.prisma.site.findUnique({ where: { id: refs.siteId }, select: { id: true } }) : undefined,
    ]);
    if ([vrf, sourceSubnet, translatedSubnet, sourceIp, translatedIp, device, site].some((item) => item === null)) throw new NotFoundException({ code: 'IPAM_NAT_REFERENCE_NOT_FOUND', message: 'Uma das entidades associadas à regra NAT não existe.' });
    return [...new Set([site?.id, vrf?.siteId, sourceSubnet?.siteId, translatedSubnet?.siteId, sourceIp?.subnet?.siteId, translatedIp?.subnet?.siteId, device?.siteId].filter((id): id is string => Boolean(id)))];
  }
  async assertNatRule(user: AuthenticatedUser, action: IpamAction, refs: NatRuleRefs) {
    const siteIds = await this.natRuleSiteIds(refs);
    const grants = await this.grants(user);
    if (!grants) return siteIds;
    if (!siteIds.length) throw new ForbiddenException({ code: 'IPAM_NAT_SITE_REQUIRED', message: 'A regra NAT tem de estar associada a um Site (diretamente, por VRF, subnet, IP ou dispositivo).' });
    const readable = this.policy.canUseIpam(user, 'READ') ? this.siteIds(grants, 'READ') : [];
    const visible = siteIds.some((siteId) => readable.includes(siteId));
    for (const siteId of siteIds) {
      try { await this.assertContext(user, action, { siteId }); } catch (error) {
        if (visible && error instanceof NotFoundException) throw new ForbiddenException({ code: 'IPAM_SCOPE_FORBIDDEN', message: 'Não tens permissão para esta operação em todos os Sites desta regra NAT.' });
        throw error;
      }
    }
    return siteIds;
  }
  async assertSubnetPlacement(user: AuthenticatedUser, action: IpamAction, placement: { siteId?: string | null; vlanId?: string | null; vrfId?: string | null; parentSubnetId?: string | null }) {
    const [site, vlan, vrf, parent] = await Promise.all([
      placement.siteId ? this.prisma.site.findUnique({ where: { id: placement.siteId }, select: { id: true } }) : null,
      placement.vlanId ? this.prisma.vlan.findUnique({ where: { id: placement.vlanId }, select: { id: true, siteId: true } }) : null,
      placement.vrfId ? this.prisma.vrf.findUnique({ where: { id: placement.vrfId }, select: { id: true, siteId: true } }) : null,
      placement.parentSubnetId ? this.prisma.subnet.findUnique({ where: { id: placement.parentSubnetId }, select: { id: true, siteId: true, vlanId: true, vrfId: true } }) : null,
    ]);
    if ((placement.siteId && !site) || (placement.vlanId && !vlan) || (placement.vrfId && !vrf) || (placement.parentSubnetId && !parent)) throw new NotFoundException({ code: 'IPAM_PLACEMENT_NOT_FOUND', message: 'Uma das entidades de contexto da subnet não existe.' });
    const siteIds = [site?.id, vlan?.siteId, vrf?.siteId, parent?.siteId].filter((id): id is string => Boolean(id));
    if (new Set(siteIds).size > 1) throw new BadRequestException({ code: 'IPAM_PLACEMENT_SITE_MISMATCH', message: 'Site, VLAN, VRF e subnet pai têm de pertencer ao mesmo Site.' });
    const context = { siteId: siteIds[0] ?? null, vlanId: vlan?.id ?? parent?.vlanId, vrfId: vrf?.id ?? parent?.vrfId, subnetId: parent?.id };
    await this.assertContext(user, action, context); return context;
  }

  async whereFor(user: AuthenticatedUser, action: IpamAction, resource: 'site' | 'vrf' | 'vlan' | 'subnet' | 'ip' | 'host' | 'nat'): Promise<any> {
    const grants = await this.grants(user); if (!grants) return {};
    if (resource === 'site') return { id: { in: [...new Set(grants.map((grant) => grant.siteId))] } };
    const siteIds = this.policy.canUseIpam(user, action) ? this.siteIds(grants, action) : [];
    if (resource === 'nat') return natRuleScopeWhere(siteIds);
    if (resource === 'vrf' || resource === 'vlan' || resource === 'subnet') return { siteId: { in: siteIds } };
    if (resource === 'ip') return { subnet: { siteId: { in: siteIds } } };
    return { ipAddresses: { some: { subnet: { siteId: { in: siteIds } } } } };
  }
}

/**
 * List scope for NAT rules, matching `natRuleSiteIds` + `assertNatRule(READ)` used by the detail route: the rule must
 * reach at least one Site through its 7 references (Site, VRF, source/translated subnet, source/translated IP, device),
 * and every Site it reaches must be in `siteIds`. A rule with no Site link is not listed for scoped users.
 */
export function natRuleScopeWhere(siteIds: string[]) {
  const inScope = { in: siteIds };
  return {
    AND: [
      { OR: [{ siteId: inScope }, { vrf: { siteId: inScope } }, { sourceSubnet: { siteId: inScope } }, { translatedSubnet: { siteId: inScope } }, { sourceIp: { subnet: { siteId: inScope } } }, { translatedIp: { subnet: { siteId: inScope } } }, { device: { siteId: inScope } }] },
      { OR: [{ siteId: null }, { siteId: inScope }] },
      { OR: [{ vrfId: null }, { vrf: { siteId: inScope } }] },
      { OR: [{ sourceSubnetId: null }, { sourceSubnet: { siteId: null } }, { sourceSubnet: { siteId: inScope } }] },
      { OR: [{ translatedSubnetId: null }, { translatedSubnet: { siteId: null } }, { translatedSubnet: { siteId: inScope } }] },
      { OR: [{ sourceIpId: null }, { sourceIp: { subnet: { siteId: null } } }, { sourceIp: { subnet: { siteId: inScope } } }] },
      { OR: [{ translatedIpId: null }, { translatedIp: { subnet: { siteId: null } } }, { translatedIp: { subnet: { siteId: inScope } } }] },
      { OR: [{ deviceId: null }, { device: { siteId: null } }, { device: { siteId: inScope } }] },
    ],
  };
}
