// api/presence/index.js — live viewer counter
//
// Each browser session owns ONE tiny blob in the `presence` container
// (blob name = session id, metadata = geo). A heartbeat re-uploads it, which
// bumps its Last-Modified. "Live" = blobs touched within STALE_MS.
//
// Why blobs and not memory: Azure Functions run on several instances and
// recycle on cold start, so an in-memory Map gave every instance its own
// (usually 1) count. One blob per session also means no write races.
//
// Falls back to an in-memory map when AZURE_STORAGE_CONNECTION_STRING is unset.

const { BlobServiceClient } = require('@azure/storage-blob');

const STALE_MS     = 75_000;  // session is "gone" after missing ~2 heartbeats
const CACHE_MS     = 4_000;   // per-instance cache of the aggregate
const CONTAINER    = 'presence';
const SID_RE       = /^[a-z0-9]{6,32}$/i;

let _container = null;
let _containerReady = null;
const memSessions = new Map(); // fallback: sid -> { lastSeen, city, country, code }
let _cache = null;             // { ts, data }

function getContainer() {
  const connStr = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!connStr) return null;
  if (!_container) {
    _container = BlobServiceClient.fromConnectionString(connStr).getContainerClient(CONTAINER);
    _containerReady = _container.createIfNotExists().catch(() => {});
  }
  return _container;
}

function countryFlag(code) {
  if (!code || code.length !== 2) return '🌐';
  return [...code.toUpperCase()]
    .map((c) => String.fromCodePoint(0x1F1E6 + c.charCodeAt(0) - 65))
    .join('');
}

const clean = (v, max = 60) => (typeof v === 'string' ? v.slice(0, max) : '') || '';

function aggregate(entries) {
  const groups = new Map();
  for (const { city, country, code } of entries) {
    const key = code ? `${code}:${city}` : '??:?';
    if (!groups.has(key)) {
      groups.set(key, { flag: countryFlag(code), city: city || null, country: country || null, code: code || null, count: 0 });
    }
    groups.get(key).count++;
  }
  return {
    count: Math.max(1, entries.length),
    locations: [...groups.values()].sort((a, b) => b.count - a.count),
  };
}

async function readLive(container) {
  if (_cache && Date.now() - _cache.ts < CACHE_MS) return _cache.data;
  const now = Date.now();
  const live = [];
  const stale = [];
  for await (const b of container.listBlobsFlat({ includeMetadata: true })) {
    const age = now - new Date(b.properties.lastModified).getTime();
    if (age <= STALE_MS) {
      const m = b.metadata || {};
      // Metadata values are URI-encoded on write (non-ASCII city names)
      const dec = (s) => { try { return decodeURIComponent(s || ''); } catch { return s || ''; } };
      live.push({ city: dec(m.city), country: dec(m.country), code: m.code || '' });
    } else if (age > STALE_MS * 4) {
      stale.push(b.name);
    }
  }
  // Best-effort garbage collection; never block the response on it
  stale.slice(0, 50).forEach((name) => container.deleteBlob(name).catch(() => {}));
  const data = aggregate(live);
  _cache = { ts: Date.now(), data };
  return data;
}

function memLive() {
  const now = Date.now();
  for (const [id, d] of memSessions) if (now - d.lastSeen > STALE_MS) memSessions.delete(id);
  return aggregate([...memSessions.values()]);
}

module.exports = async function (context, req) {
  const sid = SID_RE.test(req.query.sid || '') ? req.query.sid : null;
  const geo = {
    city: clean(req.query.city),
    country: clean(req.query.country),
    code: clean(req.query.code, 2),
  };
  const reply = (obj) => {
    context.res = {
      status: 200,
      body: JSON.stringify(obj),
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    };
  };

  const container = getContainer();

  try {
    if (container) {
      await _containerReady;
      if (sid && req.method === 'POST') {
        await container.getBlockBlobClient(sid).upload('', 0, {
          metadata: {
            city: encodeURIComponent(geo.city),
            country: encodeURIComponent(geo.country),
            code: geo.code,
          },
        });
        _cache = null; // make sure the caller sees themself counted
      } else if (sid && req.method === 'DELETE') {
        await container.deleteBlob(sid).catch(() => {});
        _cache = null;
      }
      return reply(await readLive(container));
    }
  } catch (err) {
    context.log.warn('[presence] blob storage failed, using memory:', err.message);
  }

  // In-memory fallback (local / storage not configured)
  if (sid && req.method === 'POST') memSessions.set(sid, { lastSeen: Date.now(), ...geo });
  else if (sid && req.method === 'DELETE') memSessions.delete(sid);
  return reply(memLive());
};
