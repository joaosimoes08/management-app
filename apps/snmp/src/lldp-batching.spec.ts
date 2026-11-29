import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { PollProcessor } from './poll';

/** PB-12: LLDP/CDP neighbour processing uses a fixed number of queries per poll instead of about 5 per entry. */
function harness(options: { devices?: any[]; ports?: any[]; connections?: any[] } = {}) {
  const calls: string[] = [];
  const observations: any[] = [];
  const proposals: any[] = [];
  const processor = Object.create(PollProcessor.prototype) as any;
  processor.prisma = {
    device: { findMany: async (args: any) => { calls.push('device.findMany'); processor.lastDeviceWhere = args.where; return options.devices ?? []; } },
    lldpObservation: {
      create: async () => { throw new Error('per-entry create must not be used'); },
      createMany: async ({ data }: any) => { calls.push('lldpObservation.createMany'); observations.push(...data); return { count: data.length }; },
    },
    deviceInterface: { findMany: async () => { calls.push('deviceInterface.findMany'); return options.ports ?? []; } },
    deviceConnection: { findMany: async () => { calls.push('deviceConnection.findMany'); return options.connections ?? []; } },
    $transaction: async (work: any) => { calls.push('$transaction'); return work({ topologyProposal: { findMany: async () => [], createMany: async ({ data }: any) => { proposals.push(...data); } } }); },
  };
  return { processor, calls, observations, proposals };
}

const local = (n: number) => ({ id: `if-a${n}`, deviceId: 'dev-a', name: `Gi1/0/${n}`, portKey: null });
const remote = (n: number) => ({ id: `if-r${n}`, deviceId: `dev-r${n}`, name: 'Te1/0/1', portKey: null });
const entry = (n: number, extra: any = {}) => ({ protocol: 'LLDP' as const, localPortNumber: n, localPortId: `Gi1/0/${n}`, remoteIndex: 1, systemName: `sw-${n}`, portId: 'Te1/0/1', managementAddress: `10.0.0.${n}`, rawIdentifiers: {}, ...extra });

describe('SNMP LLDP neighbour batching (PB-12)', () => {
  it('stores 40 neighbours and proposes 40 links with a constant number of queries', async () => {
    const n = 40;
    const range = [...Array(n).keys()].map((i) => i + 1);
    const { processor, calls, observations, proposals } = harness({
      devices: range.map((i) => ({ id: `dev-r${i}`, managementIp: `10.0.0.${i}` })),
      ports: [...range.map(local), ...range.map(remote)],
    });
    await processor.storeLldpObservations('dev-a', 'snap', 'site', range.map((i) => entry(i)), range.map(local));
    assert.deepEqual(calls, ['device.findMany', 'lldpObservation.createMany', 'deviceInterface.findMany', 'deviceConnection.findMany', '$transaction']);
    assert.deepEqual(processor.lastDeviceWhere.managementIp.in.length, n);
    assert.equal(observations.length, n);
    assert.ok(observations.every((row) => row.confidence === 95 && row.resolvedDeviceId === `dev-r${row.localPortNumber}`));
    assert.equal(proposals.length, n);
    assert.ok(proposals.every((item) => item.action === 'CONNECTION_ADD'));
    assert.equal(new Set(observations.map((row) => row.id)).size, n, 'each observation gets its own id');
    assert.ok(proposals.every((item) => observations.some((row) => row.id === item.context.observationId)), 'proposal context points at its stored observation');
  });

  it('leaves the neighbour unresolved when its address matches two devices in the site', async () => {
    const { processor, calls, observations, proposals } = harness({ devices: [{ id: 'x', managementIp: '10.0.0.1' }, { id: 'y', managementIp: '10.0.0.1' }] });
    await processor.storeLldpObservations('dev-a', 'snap', 'site', [entry(1)], [local(1)]);
    assert.equal(observations[0].resolvedDeviceId, null);
    assert.equal(observations[0].confidence, 50);
    assert.equal(proposals.length, 0);
    assert.deepEqual(calls, ['device.findMany', 'lldpObservation.createMany'], 'no port or connection reads without a resolved neighbour');
  });

  it('does not look up devices without a site and still stores the observations', async () => {
    const { processor, calls, observations } = harness();
    await processor.storeLldpObservations('dev-a', 'snap', null, [entry(1), entry(2, { managementAddress: undefined })], [local(1), local(2)]);
    assert.deepEqual(calls, ['lldpObservation.createMany']);
    assert.deepEqual(observations.map((row) => row.confidence), [50, 25]);
  });

  it('does nothing when the poll saw no neighbours', async () => {
    const { processor, calls } = harness();
    await processor.storeLldpObservations('dev-a', 'snap', 'site', [], []);
    assert.deepEqual(calls, []);
  });

  it('proposes one link when LLDP and CDP report the same neighbour in one poll (first entry wins)', async () => {
    const { processor, observations, proposals } = harness({ devices: [{ id: 'dev-r1', managementIp: '10.0.0.1' }], ports: [local(1), remote(1)] });
    await processor.storeLldpObservations('dev-a', 'snap', 'site', [entry(1), entry(1, { protocol: 'CDP' })], [local(1)]);
    assert.equal(observations.length, 2);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].context.protocol, 'LLDP');
    assert.equal(proposals[0].confidence, 95);
  });

  it('proposes CONNECTION_UPDATE for an existing link stored in the opposite direction, and nothing when it already matches', async () => {
    const existing = { id: 'conn-1', sourceDeviceId: 'dev-r1', targetDeviceId: 'dev-a', sourceInterfaceId: 'old-r', targetInterfaceId: 'old-a', label: 'uplink', type: 'PHYSICAL' };
    const changed = harness({ devices: [{ id: 'dev-r1', managementIp: '10.0.0.1' }], ports: [local(1), remote(1)], connections: [existing] });
    await changed.processor.storeLldpObservations('dev-a', 'snap', 'site', [entry(1)], [local(1)]);
    assert.equal(changed.proposals.length, 1);
    assert.equal(changed.proposals[0].action, 'CONNECTION_UPDATE');
    assert.equal(changed.proposals[0].connectionId, 'conn-1');
    assert.deepEqual([changed.proposals[0].observedValues.sourceInterfaceId, changed.proposals[0].observedValues.targetInterfaceId], ['if-r1', 'if-a1']);

    const same = harness({ devices: [{ id: 'dev-r1', managementIp: '10.0.0.1' }], ports: [local(1), remote(1)], connections: [{ ...existing, sourceInterfaceId: 'if-r1', targetInterfaceId: 'if-a1' }] });
    await same.processor.storeLldpObservations('dev-a', 'snap', 'site', [entry(1)], [local(1)]);
    assert.equal(same.proposals.length, 0);
  });

  it('skips the link when a port name is ambiguous on either side', async () => {
    const { processor, proposals } = harness({ devices: [{ id: 'dev-r1', managementIp: '10.0.0.1' }], ports: [local(1), remote(1), { id: 'dup', deviceId: 'dev-r1', name: 'Other', portKey: 'Te1/0/1' }] });
    await processor.storeLldpObservations('dev-a', 'snap', 'site', [entry(1)], [local(1)]);
    assert.equal(proposals.length, 0);
  });
});
