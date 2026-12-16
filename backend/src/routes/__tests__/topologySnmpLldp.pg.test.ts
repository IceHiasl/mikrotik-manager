/**
 * An SNMP switch's own LLDP table on the topology map, against a real
 * Postgres: stored as the SNMP read gives it, then the map names the switch's
 * ports by what it calls them and draws what only it hears. A Netgear showed
 * its port descriptions on the map ("Uplink core"), because that's all it
 * announces to a MikroTik.
 *
 * Runs when PG_E2E_URL names a test database (CI and the preflight start one).
 */
let currentUser: Record<string, unknown> = {};
jest.mock('../../middleware/auth', () => {
  const actual = jest.requireActual('../../middleware/auth');
  return {
    ...actual,
    requireAuth: (req: { user?: unknown; siteId?: unknown }, _res: unknown, next: () => void) => {
      const user = JSON.parse(JSON.stringify(currentUser)) as { role: string; siteRoles?: Record<string, string> };
      if (user.siteRoles) {
        const roles = Object.values(user.siteRoles);
        user.role = roles.includes('admin') ? 'admin' : roles.includes('operator') ? 'operator' : 'viewer';
        req.siteId = Object.keys(user.siteRoles).map(Number);
      }
      req.user = user;
      next();
    },
  };
});
jest.mock('../../config/redis', () => {
  const stub = (): unknown => new Proxy({}, {
    get: (_t, prop) => (prop === 'then' ? undefined : prop === 'status' ? 'ready'
      : () => Promise.resolve(prop === 'set' ? 'OK' : null)),
  });
  return { redis: stub(), limiterRedis: () => stub(), createRedisConnection: () => stub() };
});
jest.mock('../../config/influxdb', () => ({ getQueryApi: jest.fn(), getWriteApi: jest.fn(), bucket: 'test' }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'pg';
import request from 'supertest';
import express from 'express';
import type { LldpNeighbour } from '../../utils/snmpLldp';

const PG = process.env.PG_E2E_URL;
const suite = PG ? describe : describe.skip;
jest.setTimeout(120_000);

interface Link {
  id: number; from_device_id: number | null; from_external_id?: string | null; from_interface: string | null;
  to_interface: string | null; to_interface_name?: string | null; to_interface_desc?: string | null;
  from_interface_name?: string | null; external_id?: string | null; via_snmp?: boolean;
}

suite("an SNMP switch's LLDP table on the map", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  let db: typeof import('../../config/database');
  let store: typeof import('../../services/clientIpSources').storeLldpNeighbours;
  let app: express.Express;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtm-e2e-snmplldp-'));
  const id: Record<string, number> = {};
  const one = async (sql: string, params: unknown[] = []) => (await db.query<{ id: number }>(sql, params))[0]!.id;

  const heardBy = (over: Partial<LldpNeighbour>): LldpNeighbour => ({
    localPortNum: 1, localPort: '1/0/1', localPortDesc: 'Uplink core', localChassisMac: 'A0:40:A0:11:22:33',
    chassisMac: '48:8F:5A:00:00:01', chassisId: '48:8F:5A:00:00:01', portId: 'ether5', portDesc: 'bridge/ether5',
    sysName: 'core', sysDesc: null, caps: 'bridge,router', mgmtAddress: '10.0.0.1', ...over,
  });
  const ap = heardBy({
    localPortNum: 9, localPort: '1/0/9', localPortDesc: 'AP lobby', chassisMac: '00:0B:86:00:00:09', chassisId: '00:0B:86:00:00:09',
    portId: 'eth0', portDesc: null, sysName: 'ap-lobby', caps: 'bridge,wlan-ap', mgmtAddress: '10.0.0.50',
  });

  beforeAll(async () => {
    const base = new URL(PG!);
    if (!/e2e|test/i.test(base.pathname)) throw new Error('PG_E2E_URL must name a test database');
    const name = 'mtm_e2e_snmp_lldp';
    const admin = new Client({ connectionString: PG });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    base.pathname = `/${name}`;
    process.env.DATABASE_URL = base.toString();
    process.env.SECRETS_DIR = dir;
    process.env.BACKUPS_DIR = path.join(dir, 'backups');
    process.env.ENCRYPTION_KEY = 'e2e-snmp-lldp-key-0123456789abcdef0123456';
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    jest.resetModules();
    require('../../utils/secrets').initSecrets();
    db = require('../../config/database');
    await require('../../db/migrate').runMigrations();
    store = require('../../services/clientIpSources').storeLldpNeighbours;

    app = express();
    app.use(express.json());
    app.use('/api/topology', require('../topology').default);

    id.A = await one(`INSERT INTO sites (name) VALUES ('A') RETURNING id`);
    id.B = await one(`INSERT INTO sites (name) VALUES ('B') RETURNING id`);
    id.core = await one(
      `INSERT INTO devices (name, ip_address, api_username, api_password_encrypted, device_type, site_id, status)
       VALUES ('core', '10.0.0.1', 'u', 'x', 'switch', $1, 'online') RETURNING id`, [id.A]);
    await db.query(`INSERT INTO interfaces (device_id, name, type, mac_address) VALUES ($1, 'ether5', 'ether', '48:8F:5A:00:00:01')`, [id.core]);
    // The core hears the Netgear on ether5, by the description it announces.
    await db.query(
      `INSERT INTO topology_links (from_device_id, from_interface, to_interface, neighbor_address, neighbor_identity, neighbor_mac, neighbor_caps, link_type, discovered_by)
       VALUES ($1, 'ether5', 'Uplink core', '10.0.0.20', 'S3300', 'A0:40:A0:11:22:33', 'bridge', 'lldp', 'lldp')`, [id.core]);
    id.netgear = await one(
      `INSERT INTO client_ip_sources (site_id, name, address, version, role) VALUES ($1, 'S3300', '10.0.0.20', 'v2c', 'switch') RETURNING id`, [id.A]);
    await store(id.netgear, [heardBy({}), ap]);
  });

  afterAll(async () => { await db?.pool?.end?.(); });
  beforeEach(() => { currentUser = { userId: 2, username: 'admin', role: 'admin' }; });

  const map = async () => {
    const res = await request(app).get('/api/topology');
    expect(res.status).toBe(200);
    return res.body as { links: Link[]; externalNodes: { id: string; name: string }[]; snmp: { extId: string; sourceId: number }[] };
  };

  it("names the switch's end of the core's link by what the switch calls the port", async () => {
    const body = await map();
    const toNetgear = body.links.find((l) => l.from_device_id === id.core && l.from_interface === 'ether5')!;
    expect(toNetgear).toMatchObject({ to_interface: 'Uplink core', to_interface_name: '1/0/1', to_interface_desc: 'Uplink core' });
  });

  it('draws the access point only the switch hears, from the switch', async () => {
    const body = await map();
    const netgearNode = body.snmp.find((s) => s.sourceId === id.netgear)!.extId;
    const toAp = body.links.find((l) => l.via_snmp && l.from_external_id === netgearNode)!;
    expect(toAp).toMatchObject({ from_interface: '1/0/9', to_interface: 'eth0', external_id: 'ext-lldp000b86000009' });
    expect(body.externalNodes.find((n) => n.id === 'ext-lldp000b86000009')?.name).toBe('ap-lobby');
  });

  it("replaces the stored table on the next read, and shows another site's account nothing of it", async () => {
    await store(id.netgear, [heardBy({})]);
    const rows = await db.query(`SELECT local_port FROM snmp_lldp_neighbors WHERE source_id = $1`, [id.netgear]);
    expect(rows).toEqual([{ local_port: '1/0/1' }]);
    expect((await map()).links.some((l) => l.via_snmp)).toBe(false);

    await store(id.netgear, [heardBy({}), ap]);
    currentUser = { userId: 3, username: 'b', role: 'viewer', siteRoles: { [id.B]: 'viewer' } };
    const body = await map();
    expect(body.links.some((l) => l.via_snmp || l.to_interface_name)).toBe(false);
    expect(JSON.stringify(body)).not.toContain('ap-lobby');
  });
});
