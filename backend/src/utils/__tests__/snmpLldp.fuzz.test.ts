/**
 * Fuzzing the LLDP-MIB parser: whatever an SNMP agent sends back, it may not
 * throw, and what it keeps is bounded text the topology map can draw.
 */
import fc from 'fast-check';
import { lldpNeighbours, MAX_NEIGHBOURS, LLDP_LOC_PORT, LLDP_REM, LLDP_REM_MAN_ADDR, IF_NAME, IF_ALIAS, LLDP_LOC_CHASSIS_ID } from '../snmpLldp';
import { fuzz, FUZZ_TIMEOUT_MS } from '../../test/fuzz';

jest.setTimeout(FUZZ_TIMEOUT_MS);

const prefix = fc.constantFrom(LLDP_LOC_PORT, LLDP_REM, LLDP_REM_MAN_ADDR, IF_NAME, IF_ALIAS, LLDP_LOC_CHASSIS_ID, '1.0.8802.1.1.2.1', '1.3.6.1.2.1.31.1.1.1');
const index = fc.array(fc.oneof(fc.nat(20), fc.integer({ min: -5, max: 300 }), fc.constant(Number.NaN)), { maxLength: 12 });
const oid = fc.oneof(
  fc.tuple(prefix, fc.nat(20), index).map(([p, col, idx]) => [p, col, ...idx].join('.')),
  fc.string({ maxLength: 40 }),
);
const value = fc.oneof(
  fc.uint8Array({ maxLength: 300 }).map((a) => Buffer.from(a)),
  fc.string({ maxLength: 300 }),
  fc.integer(),
  fc.double(),
  fc.bigInt(),
  fc.constant(null),
  fc.constant(undefined),
  fc.anything(),
);

describe('LLDP-MIB parser fuzz', () => {
  it('never throws, and keeps short, clean text', () => {
    fc.assert(fc.property(fc.array(fc.record({ oid, value }), { maxLength: 200 }), (rows) => {
      const list = lldpNeighbours(rows);
      expect(list.length).toBeLessThanOrEqual(MAX_NEIGHBOURS);
      for (const n of list) {
        expect(Number.isInteger(n.localPortNum)).toBe(true);
        expect(n.localPort.length).toBeGreaterThan(0);
        expect(n.chassisId.length).toBeGreaterThan(0);
        for (const t of [n.localPort, n.localPortDesc, n.chassisId, n.portId, n.portDesc, n.sysName, n.caps, n.mgmtAddress]) {
          if (t === null) continue;
          expect(t.length).toBeLessThanOrEqual(255);
          expect(t).not.toMatch(/[\u0000-\u001f\u007f]/); // eslint-disable-line no-control-regex
        }
        if (n.sysDesc !== null) expect(n.sysDesc.length).toBeLessThanOrEqual(1024);
        for (const m of [n.chassisMac, n.localChassisMac]) if (m !== null) expect(m).toMatch(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
        if (n.mgmtAddress !== null) expect(n.mgmtAddress).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
      }
    }), fuzz());
  });
});
