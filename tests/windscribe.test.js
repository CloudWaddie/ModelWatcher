import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildAlert, changes, snapshot, watch } from '../src/windscribe-watch.js';

function sample() {
  return {
    locations: {
      30: {
        name: 'Australia', premium_only: 1, p2p: 1,
        pops: [{
          datacenter_id: 354, name: 'Adelaide - Lofty', status: 1, link_speed: '1000',
          is_premium: 1, is_physical: 1, is_p2p: 1, usage: 12.4
        }]
      }
    },
    rows: [
      { id: 'location-row-australia', features: { WireGuard: 'supported' }, badges: ['Pro'] },
      { id: 'pop-row-adelaide - lofty', features: { WireGuard: 'supported', P2P: 'supported' },
        badges: ['Pro'], status: 'Operational' }
    ]
  };
}

test('load, traffic and table order are ignored; unreadable data is rejected', () => {
  const input = sample();
  input.locations[30].pops[0].usage = 97;
  input.rows[1].features.Load = '97%';
  input.locations[30].traffic = 720;
  input.rows.reverse();
  assert.equal(changes(snapshot(sample()), snapshot(input)).size, 0);
  input.rows.pop();
  assert.throws(() => snapshot(input), /Missing Windscribe row/);
  assert.throws(() => snapshot({ locations: {}, rows: [] }), /inventory/);
});

test('stable IDs distinguish renames and moves from additions and removals', () => {
  const input = sample();
  const original = snapshot(input);
  const pop = input.locations[30].pops[0];
  pop.name = 'Adelaide - Oval';
  input.rows[1].id = 'pop-row-adelaide - oval';
  assert.deepEqual([...changes(original, snapshot(input)).keys()], ['name: Adelaide - Lofty → Adelaide - Oval']);
  input.locations[31] = { ...input.locations[30], name: 'Australia South' };
  input.locations[30].pops = [];
  input.rows.push({ ...input.rows[0], id: 'location-row-australia-south' });
  assert.ok(changes(original, snapshot(input)).has('location: Australia → Australia South'));
  pop.datacenter_id = 319;
  const diff = changes(original, snapshot(input));
  assert.ok(diff.has('Location added') && diff.has('Server removed') && diff.has('Server added'));
});

test('maintenance, recovery, speed, access, protocols and future features produce readable changes', () => {
  const input = sample();
  Object.assign(input.locations[30].pops[0], { status: 0, link_speed: '10000', is_premium: 0, is_p2p: 0, new_flag: true });
  Object.assign(input.rows[1], { status: 'Maintenance', badges: ['10Gbps', 'IPv6'] });
  Object.assign(input.rows[1].features, { P2P: 'unsupported', WireGuard: 'unsupported', QUIC: 'supported' });
  const before = snapshot(sample());
  const after = snapshot(input);
  const diff = changes(before, after);
  for (const key of [
    'Status: Operational → Maintenance', 'Speed: 1 Gbps → 10 Gbps', 'Access: Pro → Free',
    'P2P: supported → unsupported', 'WireGuard: supported → unsupported', 'QUIC: — → supported',
    'new flag: — → true', 'Badges: Pro → 10Gbps, IPv6'
  ]) assert.deepEqual(diff.get(key), ['Australia · Adelaide - Lofty']);
  assert.ok(changes(after, before).has('Status: Maintenance → Operational'));
});

test('fleet-wide feature changes fit Discord field limits without dropping servers', () => {
  const names = Array.from({ length: 300 }, (_, i) => `Australia · Adelaide - ${i}`);
  const { fields } = buildAlert(new Map([['IPv6: — → supported', names]])).embeds[0];
  assert.ok(fields.every(field => field.value.length <= 1024));
  assert.deepEqual(fields.flatMap(field => field.value.split('\n')).sort(), names.sort());
});

test('silent baseline, failed delivery retry and idempotent success against a local webhook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'windscribe-'));
  const path = join(dir, 'state.json');
  const messages = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    messages.push(JSON.parse(body));
    res.writeHead(messages.length === 1 ? 503 : 204).end();
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const webhook = `http://127.0.0.1:${server.address().port}`;
  const input = sample();
  await watch(input, path, webhook);
  const baseline = readFileSync(path, 'utf8');
  assert.equal(messages.length, 0);
  input.rows[1].status = 'Maintenance';
  await assert.rejects(watch(input, path, webhook), /alert failed/);
  assert.equal(readFileSync(path, 'utf8'), baseline);
  await watch(input, path, webhook);
  await watch(input, path, webhook);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].embeds[0].fields[0].name, 'Status: Operational → Maintenance');
});
