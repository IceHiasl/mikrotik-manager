import type { ExternalNode, LinkRow, TopoDevice } from './buildTopology';
import { isGatewayNeighbour, type SiteGateway } from './siteGateway';
import { addressIndex } from './ospfLinks';
import type { SnmpRole } from '../clientIpSources';

/**
 * Links from SNMP devices' LLDP tables (snmp_lldp_neighbors, read by
 * services/clientIpSources.ts readLldp).
 *
 * Neighbour discovery on a MikroTik only learns what a switch announces about
 * its port, and a Netgear or Cisco announces the port's description when it
 * has one: the map showed "Uplink core" where the switch calls the port
 * 1/0/1. The switch's own LLDP table says which of its ports each neighbour
 * was heard on and what it calls that port. So, for each SNMP device:
 *
 *  - a link a MikroTik already reports to it gets the SNMP device's port name
 *    and description (`to_interface_name`, `to_interface_desc`). Its
 *    `to_interface` stays as discovery gave it: the map's link ids are built
 *    from it, and saved sides, colours and hidden links hang on those;
 *  - a managed device it hears that doesn't report it (discovery off on that
 *    port) gets a link, from the managed device's end;
 *  - another SNMP device, or a neighbour only it hears, gets a link from the
 *    SNMP device's own node (`from_external_id`), one per pair when both
 *    ends are SNMP devices.
 *
 * LLDP isn't always point to point (a RouterOS bridge forwards it): a port
 * that hears several neighbours adds no links, only names the ports of links
 * discovery already draws. An SNMP device no MikroTik hears gets a node of its
 * own, so its links have somewhere to start.
 */

/** One stored neighbour, with the address of the SNMP device that heard it. */
export interface SnmpLldpRow {
  /** The SNMP device's address: rows are stored on one source per address. */
  address: string;
  local_port: string;
  local_port_desc: string | null;
  local_chassis_mac: string | null;
  chassis_mac: string | null;
  chassis_id: string;
  port_id: string | null;
  port_desc: string | null;
  sys_name: string | null;
  sys_desc: string | null;
  caps: string | null;
  mgmt_address: string | null;
}

/** The capabilities an SNMP device's own node gets, from its role (#607). */
const ROLE_CAPS: Record<SnmpRole, string> = { gateway: 'router', switch: 'bridge', ap: 'wlan-ap', other: '' };

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const upper = (s: string | null | undefined) => (s ?? '').trim().toUpperCase();
const IS_MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;

/**
 * The port itself out of a RouterOS path: bridge/ether5 is ether5. A path
 * whose last part is a number (1/0/47, Gi1/0/1) is a slot and port, and stays
 * whole, as in the map's port labels (frontend utils/portLabel.ts).
 */
function portOf(s: string | null | undefined): string {
  const t = (s ?? '').trim();
  const parts = t.split('/');
  return parts.length > 1 && /^[a-z]/i.test(parts[parts.length - 1]) ? parts[parts.length - 1] : t;
}
const lastPart = (s: string | null | undefined) => norm(portOf(s));

/** What a neighbour calls its own port: its port id where that's a name, else its description. */
function remotePort(r: SnmpLldpRow): string | null {
  const p = r.port_id && !IS_MAC.test(r.port_id) ? r.port_id : r.port_desc ?? r.port_id;
  return p ? portOf(p) || p : null;
}

/** Whether a port a managed device reports is the one this row says the neighbour was heard on. */
const portMatches = (mine: string | null | undefined, r: SnmpLldpRow) => {
  const m = lastPart(mine);
  return !!m && (m === lastPart(r.port_id) || m === lastPart(r.port_desc));
};

type End = { kind: 'device'; id: number } | { kind: 'node'; id: string };

export interface SnmpTopology {
  links: LinkRow[];
  /** Nodes for SNMP devices no MikroTik hears, and for neighbours only an SNMP device hears. */
  externalNodes: ExternalNode[];
  /** Port names and descriptions for links discovery already draws, by link id. */
  enriched: Map<number, Pick<LinkRow, 'to_interface_name' | 'to_interface_desc'>>;
  /** The node each SNMP device is drawn as, where this placed it (by chassis MAC, or a node of its own): node id → source id. */
  placed: Map<string, number>;
}

export function snmpTopologyLinks(
  rows: SnmpLldpRow[],
  snmpDevices: SiteGateway[],
  devices: TopoDevice[],
  /** Interface MAC (upper case) → managed device; a MAC two devices share names neither. */
  byMac: Map<string, number>,
  existing: LinkRow[],
  externals: ExternalNode[],
): SnmpTopology {
  const inView = new Map(devices.map((d) => [d.id, d]));
  const byAddress = addressIndex(devices);
  const rowsBy = new Map<string, SnmpLldpRow[]>();
  for (const r of rows) rowsBy.set(norm(r.address), [...(rowsBy.get(norm(r.address)) ?? []), r]);
  const chassisOf = (addr: string) => upper(rowsBy.get(addr)?.find((r) => r.local_chassis_mac)?.local_chassis_mac) || null;

  // One per address (a device in several sites is a source in each), and not
  // a MikroTik that's also read over SNMP: discovery already has its view.
  const devs: { g: SiteGateway; addr: string; mac: string | null }[] = [];
  for (const g of snmpDevices) {
    const addr = norm(g.address);
    if (devs.some((d) => d.addr === addr)) continue;
    const mac = chassisOf(addr);
    if (byAddress.has(addr) || (mac && byMac.has(mac))) continue;
    devs.push({ g, addr, mac });
  }

  const nodes = new Map<string, ExternalNode>();
  const allExt = () => [...externals, ...nodes.values()];
  const sameMac = (n: ExternalNode, mac: string | null) => !!mac && upper(n.mac) === mac;

  // Where each SNMP device is on the map: the neighbour discovery heard, or a node of its own.
  const nodeOf = new Map<string, string>();
  for (const { g, addr, mac } of devs) {
    const at = externals.find((n) => isGatewayNeighbour(g, { address: n.address, name: n.name }) || sameMac(n, mac));
    if (at) { nodeOf.set(addr, at.id); continue; }
    if (!rowsBy.get(addr)?.length) continue;
    const id = `ext-snmp${g.sourceId}`;
    nodes.set(id, { id, name: g.name, address: g.address, platform: '', mac: mac ?? '', caps: ROLE_CAPS[g.role] ?? '', description: '', host: false });
    nodeOf.set(addr, id);
  }

  /**
   * Who a row's neighbour is; null for a managed device out of view or an SNMP
   * device not on the map. `create`: give a neighbour only it hears a node.
   */
  const resolve = (r: SnmpLldpRow, self: string, create: boolean): End | null => {
    const mac = upper(r.chassis_mac) || null;
    if (mac && byMac.has(mac)) {
      const id = byMac.get(mac)!;
      return inView.has(id) ? { kind: 'device', id } : null;
    }
    const mgmt = norm(r.mgmt_address);
    if (mgmt && byAddress.has(mgmt)) {
      const id = byAddress.get(mgmt)!;
      return inView.has(id) ? { kind: 'device', id } : null;
    }
    for (const d of devs) {
      if (d.addr === self) continue;
      if ((mac && d.mac === mac) || isGatewayNeighbour(d.g, { address: r.mgmt_address, name: r.sys_name })) {
        const at = nodeOf.get(d.addr);
        return at ? { kind: 'node', id: at } : null;
      }
    }
    const ext = allExt().find((n) => sameMac(n, mac) || (!!mgmt && norm(n.address) === mgmt));
    if (ext) return { kind: 'node', id: ext.id };
    const id = `ext-lldp${(mac ?? r.chassis_id).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 64)}`;
    if (!create || id === 'ext-lldp') return null;
    if (!nodes.has(id)) {
      nodes.set(id, {
        id, name: r.sys_name || r.mgmt_address || mac || r.chassis_id, address: r.mgmt_address ?? '', platform: '',
        mac: mac ?? '', caps: r.caps ?? '', description: r.sys_desc ?? '',
        // Like discovery's: no name and no capabilities is a computer's network card.
        host: !r.sys_name && !r.caps,
      });
    }
    return { kind: 'node', id };
  };

  /** The unmanaged node at the far end of a link discovery drew, as the map finds it. */
  const farNode = (l: LinkRow): string | null => {
    if (l.to_device_id) return null;
    if (l.external_id) return l.external_id;
    const e = externals.find((n) =>
      (l.neighbor_address && n.address === l.neighbor_address)
      || (l.neighbor_mac && n.mac === l.neighbor_mac)
      || (!l.neighbor_address && !l.neighbor_mac && l.neighbor_identity && n.name === l.neighbor_identity));
    return e?.id ?? null;
  };

  const links: LinkRow[] = [];
  const enriched = new Map<number, Pick<LinkRow, 'to_interface_name' | 'to_interface_desc'>>();
  // Ids of their own, -4,000,000 down: spanning tree's are -1,000,000 down,
  // OSPF's -2,000,000 and tunnels' -3,000,000. The map keys links by id.
  let n = 0;
  const base = {
    neighbor_platform: null, stp_role: null, stp_state: null, bridge_name: null,
    link_type: 'lldp', discovered_by: 'snmp', to_device_name: null, via_snmp: true,
  } as const;

  for (const { g, addr, mac } of devs) {
    const self = nodeOf.get(addr);
    const list = rowsBy.get(addr) ?? [];
    if (!self || list.length === 0) continue;
    const heardOn = new Map<string, Set<string>>();
    for (const r of list) heardOn.set(r.local_port, (heardOn.get(r.local_port) ?? new Set()).add(r.chassis_id));

    for (const r of list) {
      const crowded = (heardOn.get(r.local_port)?.size ?? 0) > 1;
      const far = resolve(r, addr, !crowded);
      if (!far) continue;

      if (far.kind === 'device') {
        // Discovery already draws this cable: name the SNMP device's end.
        const seen = existing.find((l) => l.from_device_id === far.id && farNode(l) === self && portMatches(l.from_interface, r));
        if (seen) {
          enriched.set(seen.id, {
            to_interface_name: r.local_port,
            to_interface_desc: r.local_port_desc ?? (seen.to_interface && norm(seen.to_interface) !== norm(r.local_port) ? seen.to_interface : null),
          });
          continue;
        }
        // Discovery joins the two on a port that doesn't match up: leave its line alone rather than draw a second.
        if (crowded || existing.some((l) => l.from_device_id === far.id && farNode(l) === self)) continue;
        if (links.some((l) => l.from_device_id === far.id && l.external_id === self && l.to_interface === r.local_port)) continue;
        links.push({
          ...base, id: -(4_000_000 + n++),
          from_device_id: far.id, from_interface: remotePort(r), from_device_name: inView.get(far.id)?.name ?? null,
          to_device_id: null, to_interface: r.local_port, to_interface_name: r.local_port, to_interface_desc: r.local_port_desc,
          external_id: self, neighbor_address: g.address, neighbor_identity: g.name, neighbor_mac: mac,
          neighbor_caps: ROLE_CAPS[g.role] || null, neighbor_description: null,
        });
        continue;
      }

      if (crowded || far.id === self) continue;
      // The other end's report of the same cable, when both are SNMP devices.
      const other = links.find((l) => l.from_external_id === far.id && l.external_id === self
        && (!l.to_interface || [lastPart(r.local_port), lastPart(r.local_port_desc)].includes(lastPart(l.to_interface))));
      if (other) {
        other.to_interface_name = r.local_port;
        other.to_interface_desc = r.local_port_desc;
        continue;
      }
      if (links.some((l) => l.from_external_id === self && l.external_id === far.id && l.from_interface === r.local_port)) continue;
      links.push({
        ...base, id: -(4_000_000 + n++),
        from_device_id: null, from_external_id: self, from_device_name: g.name,
        from_interface: r.local_port, from_interface_name: r.local_port, from_interface_desc: r.local_port_desc,
        to_device_id: null, to_interface: remotePort(r), external_id: far.id,
        neighbor_address: r.mgmt_address, neighbor_identity: r.sys_name, neighbor_mac: upper(r.chassis_mac) || null,
        neighbor_caps: r.caps, neighbor_description: r.sys_desc,
      });
    }
  }
  const placed = new Map<string, number>();
  for (const { g, addr } of devs) {
    const at = nodeOf.get(addr);
    if (at && !placed.has(at)) placed.set(at, g.sourceId);
  }
  return { links, externalNodes: [...nodes.values()], enriched, placed };
}
