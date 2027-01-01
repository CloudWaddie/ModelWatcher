import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { saveStateIfChanged } from './state-file.js';
import { sendDiscordWebhook } from './webhook.js';

const PAGE = 'https://windscribe.com/vpn-servers';
const volatile = /(?:^|[_ -])(?:load|usage|utili[sz]ation|traffic|latency|ping|connections|users|timestamp|updated_at)(?:$|[_ -])/i;

function stableFields(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !volatile.test(key)));
}

export function snapshot({ locations, rows }) {
  const table = new Map(rows.map(row => [row.id, row]));
  if (table.size !== rows.length) throw new Error('Duplicate Windscribe rows');
  const result = { locations: {}, servers: {} };
  function takeRow(id) {
    const row = table.get(id);
    if (!row || !Object.keys(row.features).length) throw new Error(`Missing Windscribe row: ${id}`);
    table.delete(id);
    return row;
  }

  for (const [id, location] of Object.entries(locations)) {
    const { name, pops, pops_enabled, premium_only, p2p, ...details } = location;
    const group = takeRow(`location-row-${name.toLowerCase().replaceAll(' ', '-')}`);
    result.locations[id] = {
      name, ...stableFields(details), ...stableFields(group.features),
      Access: premium_only ? 'Pro' : 'Free available',
      'P2P policy': p2p ? 'enabled' : 'disabled',
      Badges: group.badges
    };
    for (const pop of pops) {
      const { datacenter_id, name, link_speed, status, is_premium, is_physical, is_p2p, ...extra } = pop;
      const row = takeRow(`pop-row-${name.toLowerCase()}`);
      if (!Number.isInteger(datacenter_id) || result.servers[datacenter_id] || !row.status ||
          !Number.isFinite(Number(link_speed)) || [link_speed, status, is_premium, is_physical, is_p2p].some(v => v == null)) {
        throw new Error(`Invalid Windscribe server: ${name}`);
      }
      result.servers[datacenter_id] = {
        name, location: id, Status: row.status, Speed: `${Number(link_speed) / 1000} Gbps`,
        Access: is_premium ? 'Pro' : 'Free', ...stableFields(extra), ...stableFields(row.features),
        Badges: row.badges, 'Status code': status, is_physical, is_p2p
      };
    }
  }
  if (table.size || !Object.keys(result.servers).length) {
    throw new Error('Windscribe table and inventory do not match');
  }
  return result;
}

function display(value) {
  if (value === undefined) return '—';
  if (Array.isArray(value)) return value.join(', ') || 'none';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function changes(before, after) {
  const groups = new Map();
  function add(change, label) {
    if (!groups.has(change)) groups.set(change, []);
    groups.get(change).push(label);
  }
  for (const type of ['locations', 'servers']) {
    const kind = type === 'servers' ? 'Server' : 'Location';
    const ids = new Set([...Object.keys(before[type]), ...Object.keys(after[type])]);
    for (const id of ids) {
      const old = before[type][id];
      const next = after[type][id];
      const item = next ?? old;
      const region = (next ? after : before).locations[item.location];
      const label = region ? `${region.name} · ${item.name}` : item.name;
      if (!old || !next) {
        const summary = region ? ` (${item.Speed}, ${item.Access}, ${item.Status})` : '';
        add(`${kind} ${next ? 'added' : 'removed'}`, label + summary);
        continue;
      }
      for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
        if (isDeepStrictEqual(old[key], next[key])) continue;
        if (key === 'Status code' && old.Status !== next.Status) continue;
        if (key === 'is_physical' && old['On-Site'] !== next['On-Site']) continue;
        if (key === 'is_p2p' && old.P2P !== next.P2P) continue;
        if (key === 'Badges') {
          const redundant = badge => (badge === '10Gbps' && old.Speed !== next.Speed) ||
            (badge === 'Pro' && old.Access !== next.Access);
          const changed = [...old.Badges, ...next.Badges].filter(b => old.Badges.includes(b) !== next.Badges.includes(b));
          if (changed.every(redundant)) continue;
        }
        const from = key === 'location' ? before.locations[old.location].name : display(old[key]);
        const to = key === 'location' ? after.locations[next.location].name : display(next[key]);
        add(`${key.replaceAll('_', ' ')}: ${from} → ${to}`, label);
      }
    }
  }
  return groups;
}

export function buildAlert(groups) {
  const fields = [];
  for (const [name, labels] of groups) {
    let value = '';
    for (const label of labels.sort()) {
      if (value && value.length + label.length + 1 > 1024) {
        fields.push({ name, value });
        value = '';
      }
      value = value ? `${value}\n${label}` : label;
    }
    fields.push({ name, value });
  }
  return {
    username: 'Sparkly',
    embeds: [{
      title: 'Windscribe · Server changes', url: PAGE, color: 0x21d9c4,
      fields, timestamp: new Date().toISOString()
    }]
  };
}

export async function watch(sample, path, webhook) {
  const current = snapshot(sample);
  console.log(`Read ${Object.keys(current.servers).length} servers across ${Object.keys(current.locations).length} locations`);
  if (existsSync(path)) {
    const groups = changes(JSON.parse(readFileSync(path, 'utf8')), current);
    if (!groups.size) {
      console.log('No Windscribe changes');
      return;
    }
    if (!await sendDiscordWebhook(webhook, buildAlert(groups))) {
      throw new Error('Windscribe alert failed; keeping previous state');
    }
  } else {
    console.log('Saving initial Windscribe baseline without sending alerts');
  }
  saveStateIfChanged(path, current, 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await watch(JSON.parse(readFileSync(process.argv[2], 'utf8')), 'logs/windscribe-state.json', process.env.SPARKLY_WEBHOOK);
}
