import {
  lldpNeighbours, macOf, capsOf, LLDP_LOC_CHASSIS_SUBTYPE, LLDP_LOC_CHASSIS_ID, LLDP_LOC_PORT, LLDP_REM, LLDP_REM_MAN_ADDR,
  IF_NAME, IF_ALIAS,
} from '../snmpLldp';

const s = (v: string) => Buffer.from(v);
const mac = (hex: string) => Buffer.from(hex.replace(/:/g, ''), 'hex');

/** A Netgear S3300 as it answers: LLDP's local port number is the ifIndex, ports named 1/0/n, descriptions in ifAlias. */
const netgear = [
  { oid: LLDP_LOC_CHASSIS_SUBTYPE, value: 4 },
  { oid: LLDP_LOC_CHASSIS_ID, value: mac('a0:40:a0:11:22:33') },
  // Port 1: its id is a local name, its description the one typed for it.
  { oid: `${LLDP_LOC_PORT}.2.1`, value: 7 },
  { oid: `${LLDP_LOC_PORT}.3.1`, value: s('g1') },
  { oid: `${LLDP_LOC_PORT}.4.1`, value: s('Uplink core') },
  { oid: `${IF_NAME}.1`, value: s('1/0/1') },
  { oid: `${IF_ALIAS}.1`, value: s('Uplink core') },
  { oid: `${IF_NAME}.2`, value: s('1/0/2') },
  // A MikroTik on 1/0/1: chassis MAC, port id ether5 (interfaceName).
  { oid: `${LLDP_REM}.4.0.1.3`, value: 4 },
  { oid: `${LLDP_REM}.5.0.1.3`, value: mac('48:8f:5a:00:00:01') },
  { oid: `${LLDP_REM}.6.0.1.3`, value: 5 },
  { oid: `${LLDP_REM}.7.0.1.3`, value: s('ether5') },
  { oid: `${LLDP_REM}.8.0.1.3`, value: s('bridge/ether5') },
  { oid: `${LLDP_REM}.9.0.1.3`, value: s('core-sw') },
  { oid: `${LLDP_REM}.10.0.1.3`, value: s('MikroTik RouterOS 7.16') },
  { oid: `${LLDP_REM}.12.0.1.3`, value: Buffer.from([0x28]) }, // bridge, router
  { oid: `${LLDP_REM_MAN_ADDR}.3.0.1.3.1.4.10.0.0.1`, value: 2 },
  // A computer on 1/0/2: its port id is its MAC, nothing else.
  { oid: `${LLDP_REM}.4.0.2.1`, value: 4 },
  { oid: `${LLDP_REM}.5.0.2.1`, value: mac('00:11:22:33:44:55') },
  { oid: `${LLDP_REM}.6.0.2.1`, value: 3 },
  { oid: `${LLDP_REM}.7.0.2.1`, value: mac('00:11:22:33:44:55') },
];

describe('LLDP neighbours from LLDP-MIB', () => {
  it('names each port as the switch does, with its description', () => {
    const list = lldpNeighbours(netgear);
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({
      localPortNum: 1, localPort: '1/0/1', localPortDesc: 'Uplink core', localChassisMac: 'A0:40:A0:11:22:33',
      chassisMac: '48:8F:5A:00:00:01', chassisId: '48:8F:5A:00:00:01', portId: 'ether5', portDesc: 'bridge/ether5',
      sysName: 'core-sw', sysDesc: 'MikroTik RouterOS 7.16', caps: 'bridge,router', mgmtAddress: '10.0.0.1',
    });
    expect(list[1]).toMatchObject({ localPort: '1/0/2', localPortDesc: null, portId: '00:11:22:33:44:55', sysName: null, caps: null });
  });

  it('takes a port id that is the interface name over ifName, and falls back to the port number', () => {
    const cisco = [
      { oid: `${LLDP_LOC_PORT}.2.7`, value: 5 },
      { oid: `${LLDP_LOC_PORT}.3.7`, value: s('Gi1/0/7') },
      { oid: `${IF_NAME}.7`, value: s('Vl1') }, // a different ifIndex numbering
      { oid: `${LLDP_REM}.5.0.7.1`, value: s('switch-b') },
      { oid: `${LLDP_REM}.5.0.9.1`, value: s('switch-c') },
    ];
    const [a, b] = lldpNeighbours(cisco);
    expect(a).toMatchObject({ localPort: 'Gi1/0/7', chassisMac: null, chassisId: 'switch-b' });
    expect(b).toMatchObject({ localPort: 'port 9' });
  });

  it('drops a description that is only the name again, and a neighbour with no chassis id', () => {
    const rows = [
      { oid: `${IF_NAME}.3`, value: s('ge-0/0/3') },
      { oid: `${IF_ALIAS}.3`, value: s('GE-0/0/3') },
      { oid: `${LLDP_REM}.5.0.3.1`, value: mac('00:00:00:00:00:03') },
      { oid: `${LLDP_REM}.9.0.3.2`, value: s('no chassis id') },
    ];
    expect(lldpNeighbours(rows)).toEqual([expect.objectContaining({ localPort: 'ge-0/0/3', localPortDesc: null })]);
  });

  it('reads capabilities as RouterOS words, and MACs in either form', () => {
    expect(capsOf(Buffer.from([0x10]))).toBe('wlan-ap');
    expect(capsOf(Buffer.from([0x01]))).toBe('station-only');
    expect(capsOf(Buffer.from([0x00]))).toBeNull();
    expect(macOf(mac('aa:bb:cc:dd:ee:ff'))).toBe('AA:BB:CC:DD:EE:FF');
    expect(macOf('aa-bb-cc-dd-ee-ff')).toBe('AA:BB:CC:DD:EE:FF');
    expect(macOf('abcdef')).toBeNull();
  });

  it('keeps only IPv4 management addresses', () => {
    const v6 = [
      { oid: `${LLDP_REM}.5.0.1.1`, value: s('x') },
      { oid: `${LLDP_REM_MAN_ADDR}.3.0.1.1.2.16.${'0.'.repeat(15)}1`, value: 2 },
    ];
    expect(lldpNeighbours(v6)[0].mgmtAddress).toBeNull();
  });
});
