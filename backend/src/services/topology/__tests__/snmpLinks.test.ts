/** Links and port names from SNMP devices' LLDP tables, without a database. */
jest.mock('../../../config/database', () => ({ query: jest.fn(), queryOne: jest.fn() }));
import { snmpTopologyLinks, type SnmpLldpRow } from '../snmpLinks';
import type { SiteGateway } from '../siteGateway';
import type { ExternalNode, LinkRow, TopoDevice } from '../buildTopology';

const NETGEAR = '10.0.0.20';
const NETGEAR_MAC = 'A0:40:A0:11:22:33';
const CORE_MAC = '48:8F:5A:00:00:01';

const devices: TopoDevice[] = [{ id: 1, name: 'core', ip_address: '10.0.0.1' }];
const byMac = new Map([[CORE_MAC, 1]]);

const snmpDev = (sourceId: number, address: string, name: string, role: SiteGateway['role'] = 'switch'): SiteGateway => ({
  sourceId, siteId: 1, name, address, sysName: name, ownAddresses: new Set([address]), wan: [], ok: true, role, nameUnique: true,
});
const netgear = snmpDev(5, NETGEAR, 'S3300');

const row = (over: Partial<SnmpLldpRow>): SnmpLldpRow => ({
  address: NETGEAR, local_port: '1/0/1', local_port_desc: 'Uplink core', local_chassis_mac: NETGEAR_MAC,
  chassis_mac: CORE_MAC, chassis_id: CORE_MAC, port_id: 'ether5', port_desc: 'bridge/ether5',
  sys_name: 'core', sys_desc: null, caps: 'bridge,router', mgmt_address: '10.0.0.1', ...over,
});

/** The Netgear as the core's discovery found it, and the link it reported, port named by its description. */
const heard: ExternalNode = { id: 'ext-a040a0112233', name: 'S3300', address: NETGEAR, platform: '', mac: NETGEAR_MAC, caps: 'bridge', description: '', host: false };
const reported = {
  id: 42, from_device_id: 1, from_interface: 'ether5', to_device_id: null, to_interface: 'Uplink core',
  neighbor_address: NETGEAR, neighbor_mac: NETGEAR_MAC, neighbor_identity: 'S3300',
} as LinkRow;

describe('SNMP devices\' LLDP tables on the map', () => {
  it('names the switch\'s end of a link discovery draws, leaving the link itself alone', () => {
    const out = snmpTopologyLinks([row({})], [netgear], devices, byMac, [reported], [heard]);
    expect(out.links).toEqual([]);
    expect(out.externalNodes).toEqual([]);
    expect(out.enriched.get(42)).toEqual({ to_interface_name: '1/0/1', to_interface_desc: 'Uplink core' });
    expect(out.placed.get(heard.id)).toBe(5);
  });

  it('keeps discovery\'s port as the description when the switch has none of its own', () => {
    const out = snmpTopologyLinks([row({ local_port_desc: null })], [netgear], devices, byMac, [reported], [heard]);
    expect(out.enriched.get(42)).toEqual({ to_interface_name: '1/0/1', to_interface_desc: 'Uplink core' });
  });

  it('draws the cable from the managed device when its discovery doesn\'t report it', () => {
    const out = snmpTopologyLinks([row({})], [netgear], devices, byMac, [], [heard]);
    expect(out.links).toHaveLength(1);
    expect(out.links[0]).toMatchObject({
      from_device_id: 1, from_interface: 'ether5', external_id: heard.id,
      to_interface: '1/0/1', to_interface_name: '1/0/1', to_interface_desc: 'Uplink core', via_snmp: true, link_type: 'lldp',
    });
  });

  it('gives an SNMP device no MikroTik hears a node of its own, and links what only it hears', () => {
    const ap = row({
      local_port: '1/0/9', local_port_desc: 'AP lobby', chassis_mac: '00:0B:86:00:00:09', chassis_id: '00:0B:86:00:00:09',
      port_id: 'eth0', port_desc: null, sys_name: 'ap-lobby', caps: 'bridge,wlan-ap', mgmt_address: '10.0.0.50',
    });
    const out = snmpTopologyLinks([ap], [netgear], devices, byMac, [], []);
    expect(out.externalNodes.map((n) => n.id).sort()).toEqual(['ext-lldp000b86000009', 'ext-snmp5']);
    expect(out.placed.get('ext-snmp5')).toBe(5);
    expect(out.links[0]).toMatchObject({
      from_device_id: null, from_external_id: 'ext-snmp5', from_interface: '1/0/9', from_interface_desc: 'AP lobby',
      external_id: 'ext-lldp000b86000009', to_interface: 'eth0',
    });
    expect(out.externalNodes.find((n) => n.id === 'ext-lldp000b86000009')).toMatchObject({ name: 'ap-lobby', caps: 'bridge,wlan-ap', host: false });
  });

  it('joins two SNMP switches once, with both ends\' ports', () => {
    const other = snmpDev(6, '10.0.0.21', 'S3300-B');
    const rows = [
      row({ local_port: '1/0/48', local_port_desc: null, chassis_mac: 'A0:40:A0:44:55:66', chassis_id: 'A0:40:A0:44:55:66', port_id: '1/0/47', port_desc: null, sys_name: 'S3300-B', mgmt_address: '10.0.0.21' }),
      row({ address: '10.0.0.21', local_chassis_mac: 'A0:40:A0:44:55:66', local_port: '1/0/47', local_port_desc: null, chassis_mac: NETGEAR_MAC, chassis_id: NETGEAR_MAC, port_id: '1/0/48', port_desc: null, sys_name: 'S3300', mgmt_address: NETGEAR }),
    ];
    const out = snmpTopologyLinks(rows, [netgear, other], devices, byMac, [], []);
    expect(out.links).toHaveLength(1);
    expect(out.links[0]).toMatchObject({ from_external_id: 'ext-snmp5', from_interface: '1/0/48', external_id: 'ext-snmp6', to_interface: '1/0/47', to_interface_name: '1/0/47' });
  });

  it('adds no link from a port that hears several neighbours, but still names discovery\'s', () => {
    const rows = [row({}), row({ chassis_mac: '00:11:22:33:44:55', chassis_id: '00:11:22:33:44:55', port_id: 'eth0', sys_name: 'pc', mgmt_address: null })];
    const out = snmpTopologyLinks(rows, [netgear], devices, byMac, [reported], [heard]);
    expect(out.links).toEqual([]);
    expect(out.externalNodes).toEqual([]);
    expect(out.enriched.get(42)?.to_interface_name).toBe('1/0/1');
  });

  it('leaves out a MikroTik read over SNMP, and a managed device out of view', () => {
    const mikrotik = snmpDev(7, '10.0.0.1', 'core');
    expect(snmpTopologyLinks([row({ address: '10.0.0.1' })], [mikrotik], devices, byMac, [], []).links).toEqual([]);
    const elsewhere = new Map([[CORE_MAC, 99]]);
    expect(snmpTopologyLinks([row({ mgmt_address: null })], [netgear], devices, elsewhere, [], [heard]).links).toEqual([]);
  });
});
