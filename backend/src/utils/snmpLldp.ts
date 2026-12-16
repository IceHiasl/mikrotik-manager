/**
 * An SNMP device's LLDP neighbours, from the standard LLDP-MIB (IEEE 802.1AB).
 *
 * A switch that isn't a MikroTik (a Netgear, a Cisco) knows which of its own
 * ports each LLDP neighbour was heard on, and what it calls that port. A
 * MikroTik only learns what the switch chose to announce: often the port's
 * description rather than its name, so the map showed "Uplink core" where the
 * switch calls the port 1/0/1. Read from the switch itself, every link it sees
 * gets its port's name, and links no MikroTik hears get drawn at all.
 *
 *   lldpLocChassisId        1.0.8802.1.1.2.1.3.2.0 (subtype .3.1.0)
 *   lldpLocPortTable        1.0.8802.1.1.2.1.3.7.1  .2 id subtype, .3 id, .4 description; index: local port number
 *   lldpRemTable            1.0.8802.1.1.2.1.4.1.1  index: time mark, local port number, remote index
 *                           .4/.5 chassis id subtype and id, .6/.7 port id subtype and id, .8 port description,
 *                           .9 system name, .10 system description, .12 capabilities enabled
 *   lldpRemManAddrTable     1.0.8802.1.1.2.1.4.2.1  the remote's management address, in the index
 *   IF-MIB ifName, ifAlias  the local port's name and description, by ifIndex
 *
 * Pure: the walk is in services/clientIpSources.ts.
 */
export const LLDP = '1.0.8802.1.1.2.1';
export const LLDP_LOC_CHASSIS_SUBTYPE = `${LLDP}.3.1.0`;
export const LLDP_LOC_CHASSIS_ID = `${LLDP}.3.2.0`;
export const LLDP_LOC_PORT = `${LLDP}.3.7.1`;
export const LLDP_REM = `${LLDP}.4.1.1`;
export const LLDP_REM_MAN_ADDR = `${LLDP}.4.2.1`;
/** IF-MIB ifXEntry: column 1 is ifName, 18 ifAlias. */
const IF_X_ENTRY = '1.3.6.1.2.1.31.1.1.1';
export const IF_NAME = `${IF_X_ENTRY}.1`;
export const IF_ALIAS = `${IF_X_ENTRY}.18`;

/** The tables to walk, in this order; the chassis id is read by GET. */
export const LLDP_WALK = [LLDP_LOC_PORT, LLDP_REM, LLDP_REM_MAN_ADDR, IF_NAME, IF_ALIAS];

/** One neighbour an SNMP device heard on one of its ports. */
export interface LldpNeighbour {
  /** The device's own port: LLDP's local port number. */
  localPortNum: number;
  /** What the device calls that port (ifName, 1/0/1). */
  localPort: string;
  /** The port's description (ifAlias), when it has one other than its name. */
  localPortDesc: string | null;
  /** The device's own chassis MAC, when it announces one: how a MikroTik that hears it knows it. */
  localChassisMac: string | null;
  /** The neighbour's chassis MAC (upper case, colons), when its chassis id is one. */
  chassisMac: string | null;
  /** The neighbour's chassis id as text, whatever its kind. */
  chassisId: string;
  /** The neighbour's port: its id as a name where it is one (ether5), or a MAC. */
  portId: string | null;
  portDesc: string | null;
  sysName: string | null;
  sysDesc: string | null;
  /** Capabilities enabled, in RouterOS's words (bridge,router,wlan-ap): what the map types neighbours by. */
  caps: string | null;
  /** An IPv4 or IPv6 management address it announced. */
  mgmtAddress: string | null;
}

type Row = { oid: string; value: unknown };

/** Lengths kept: a name is short, a system description a paragraph. */
const MAX_NAME = 255;
const MAX_DESC = 1024;
/** Neighbours kept per device: a switch hearing a whole bridge domain on every port is still bounded. */
export const MAX_NEIGHBOURS = 2000;

const clean = (s: string, max: number): string | null => {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return t || null;
};

/** Text from an OctetString; a number from an Integer. Anything else is nothing. */
const text = (v: unknown, max = MAX_NAME): string | null => {
  if (Buffer.isBuffer(v)) return clean(v.toString('utf8'), max);
  if (typeof v === 'string') return clean(v, max);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

const int = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Buffer.isBuffer(v) && v.length <= 4 ? v.reduce((a, b) => a * 256 + b, 0) : NaN;
  return Number.isInteger(n) ? n : null;
};

/** Six bytes as AA:BB:CC:DD:EE:FF; also takes one already written as text. */
export function macOf(v: unknown): string | null {
  if (Buffer.isBuffer(v) && v.length === 6) return [...v].map((x) => x.toString(16).padStart(2, '0')).join(':').toUpperCase();
  const s = Buffer.isBuffer(v) ? v.toString('latin1') : typeof v === 'string' ? v : '';
  const m = /^\s*([0-9a-f]{2})[:\- ]?([0-9a-f]{2})[:\- ]?([0-9a-f]{2})[:\- ]?([0-9a-f]{2})[:\- ]?([0-9a-f]{2})[:\- ]?([0-9a-f]{2})\s*$/i.exec(s);
  return m ? m.slice(1).join(':').toUpperCase() : null;
}

const MAC_TEXT = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;

/** Chassis id subtypes (LldpChassisIdSubtype) and port id subtypes (LldpPortIdSubtype) that are a MAC. */
const CHASSIS_MAC = 4;
const PORT_MAC = 3;
/** Port id subtypes that name the port: interfaceAlias 1, interfaceName 5, local 7. */
const PORT_NAMED = new Set([1, 5, 7]);
const PORT_IF_NAME = 5;

/** LldpSystemCapabilitiesMap, a BITS: bit 0 is the first octet's top bit. */
const CAPS = ['other', 'repeater', 'bridge', 'wlan-ap', 'router', 'telephone', 'docsis-cable-device', 'station-only'];

export function capsOf(v: unknown): string | null {
  const b = Buffer.isBuffer(v) ? v : null;
  if (!b || b.length === 0) return null;
  const out: string[] = [];
  for (let bit = 0; bit < CAPS.length; bit++) {
    if (b[bit >> 3] !== undefined && (b[bit >> 3] & (0x80 >> (bit & 7)))) out.push(CAPS[bit]);
  }
  return out.length ? out.join(',') : null;
}

/**
 * A port or chassis id as text: a MAC written out, otherwise its characters.
 * Bytes that aren't text are written as a MAC when there are six, else in hex.
 */
function idText(subtypeIsMac: boolean, v: unknown): string | null {
  const m = subtypeIsMac ? macOf(v) : null;
  if (m) return m;
  // eslint-disable-next-line no-control-regex
  if (Buffer.isBuffer(v) && v.length > 0 && /[\u0000-\u0008\u000e-\u001f\u007f]/.test(v.toString('latin1'))) {
    return macOf(v) ?? v.subarray(0, 64).toString('hex');
  }
  return text(v);
}

/** Splits an OID under `prefix` into its column and the numbers of its index. */
function cell(oid: string, prefix: string): { col: number; idx: number[] } | null {
  if (!oid.startsWith(prefix + '.')) return null;
  const parts = oid.slice(prefix.length + 1).split('.').map(Number);
  if (parts.length < 2 || parts.some((p) => !Number.isInteger(p) || p < 0)) return null;
  return { col: parts[0], idx: parts.slice(1) };
}

/**
 * An IPv4 management address from lldpRemManAddrTable's index: time mark,
 * local port, remote index, address subtype (1, IPv4), length, the bytes.
 * Only IPv4: it's what the map's neighbours are known by.
 */
function manAddrOf(idx: number[]): { key: string; address: string } | null {
  if (idx.length !== 9) return null;
  const [t, p, i, subtype, len, ...bytes] = idx;
  if (subtype !== 1 || len !== 4 || bytes.some((b) => b > 255)) return null;
  return { key: `${t}.${p}.${i}`, address: bytes.join('.') };
}

/**
 * The neighbours from the walked rows. A row that doesn't fit is skipped, and
 * so is a neighbour with no chassis id: nothing would say who it is.
 */
export function lldpNeighbours(rows: Row[]): LldpNeighbour[] {
  const ifName = new Map<number, string>();
  const ifAlias = new Map<number, string>();
  const loc = new Map<number, { subtype?: number; id?: unknown; desc?: unknown }>();
  const rem = new Map<string, { port: number; cols: Map<number, unknown> }>();
  const mgmt = new Map<string, string>();
  let localSubtype: number | null = null;
  let localId: unknown = null;

  for (const r of rows) {
    if (typeof r?.oid !== 'string') continue;
    if (r.oid === LLDP_LOC_CHASSIS_SUBTYPE) { localSubtype = int(r.value); continue; }
    if (r.oid === LLDP_LOC_CHASSIS_ID) { localId = r.value; continue; }
    let c = cell(r.oid, IF_X_ENTRY);
    if (c && (c.col === 1 || c.col === 18) && c.idx.length === 1) {
      const t = text(r.value);
      if (t) (c.col === 1 ? ifName : ifAlias).set(c.idx[0], t);
      continue;
    }
    c = cell(r.oid, LLDP_LOC_PORT);
    if (c && c.idx.length === 1) {
      const e = loc.get(c.idx[0]) ?? {};
      if (c.col === 2) e.subtype = int(r.value) ?? undefined;
      else if (c.col === 3) e.id = r.value;
      else if (c.col === 4) e.desc = r.value;
      loc.set(c.idx[0], e);
      continue;
    }
    c = cell(r.oid, LLDP_REM);
    if (c && c.idx.length === 3) {
      const key = c.idx.join('.');
      const e = rem.get(key) ?? { port: c.idx[1], cols: new Map<number, unknown>() };
      if (!rem.has(key)) {
        if (rem.size >= MAX_NEIGHBOURS) continue;
        rem.set(key, e);
      }
      e.cols.set(c.col, r.value);
      continue;
    }
    c = cell(r.oid, LLDP_REM_MAN_ADDR);
    if (c) {
      const m = manAddrOf(c.idx);
      if (m && !mgmt.has(m.key)) mgmt.set(m.key, m.address);
    }
  }

  const localId_ = localSubtype === CHASSIS_MAC || localSubtype === null ? idText(localSubtype === CHASSIS_MAC, localId) : null;
  const localChassisMac = localId_ && MAC_TEXT.test(localId_) ? localId_ : null;

  const portName = (n: number): { name: string; desc: string | null } => {
    const l = loc.get(n);
    const locId = l?.id !== undefined && l.subtype !== undefined && PORT_NAMED.has(l.subtype) ? text(l.id) : null;
    // A port id that is the interface's name is exact. Otherwise IF-MIB's name
    // for the port number, which most switches (Netgear, HPE, Juniper) use as
    // the ifIndex; then whatever the port id is.
    const name = (l?.subtype === PORT_IF_NAME ? locId : null) ?? ifName.get(n) ?? locId ?? `port ${n}`;
    const desc = (l?.desc !== undefined ? text(l.desc) : null) ?? ifAlias.get(n) ?? null;
    return { name, desc: desc && desc.toLowerCase() !== name.toLowerCase() ? desc : null };
  };

  const out: LldpNeighbour[] = [];
  for (const [key, { port, cols }] of rem) {
    const chassisSubtype = int(cols.get(4));
    const chassisId = idText(chassisSubtype === CHASSIS_MAC, cols.get(5));
    // A MAC by its subtype, or six bytes (not text) from an agent that leaves the subtype out.
    const chassisMac = (chassisSubtype === CHASSIS_MAC || chassisSubtype === null) && chassisId && MAC_TEXT.test(chassisId) ? chassisId : null;
    if (!chassisId) continue;
    const portSubtype = int(cols.get(6));
    const local = portName(port);
    out.push({
      localPortNum: port,
      localPort: local.name,
      localPortDesc: local.desc,
      localChassisMac,
      chassisMac,
      chassisId,
      portId: idText(portSubtype === PORT_MAC, cols.get(7)),
      portDesc: text(cols.get(8)),
      sysName: text(cols.get(9)),
      sysDesc: text(cols.get(10), MAX_DESC),
      caps: capsOf(cols.get(12)),
      mgmtAddress: mgmt.get(key) ?? null,
    });
  }
  return out.sort((a, b) => a.localPortNum - b.localPortNum || a.chassisId.localeCompare(b.chassisId));
}
