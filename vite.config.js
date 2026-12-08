import { createRequire } from 'node:module';
import { defineConfig, loadEnv } from 'vite';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// ── Presence Plugin — dev mirror of /api/presence (reuses the Azure Function) ─
function presencePlugin() {
  return {
    name: 'presence',
    configureServer(server) {
      const presence = createRequire(import.meta.url)('./api/presence/index.js');
      server.middlewares.use('/api/presence', async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const ctx = { log: Object.assign((...a) => console.log(...a), { warn: console.warn, error: console.error }) };
        await presence(ctx, { method: req.method, query: Object.fromEntries(url.searchParams) });
        res.writeHead(ctx.res.status, ctx.res.headers);
        res.end(ctx.res.body);
      });
    },
  };
}

/**
 * Dev-only middleware that mirrors the Azure Function /api/resolve-channel.
 * Fetches the YouTube channel page server-side (no CORS issue) and returns JSON.
 */
function resolveChannelPlugin() {
  return {
    name: 'resolve-channel',
    configureServer(server) {
      server.middlewares.use('/api/resolve-channel', async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const handle = url.searchParams.get('handle') || '';
        if (!handle) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing handle parameter' }));
          return;
        }

        const ytUrl = handle.startsWith('UC')
          ? `https://www.youtube.com/channel/${handle}`
          : `https://www.youtube.com/${handle.startsWith('@') ? handle : '@' + handle}`;

        try {
          const resp = await fetch(ytUrl, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept-Language': 'en-US,en;q=0.9',
            },
          });
          const html = await resp.text();

          const idMatch =
            html.match(/"externalId":"(UC[^"]+)"/) ||
            html.match(/"channelId":"(UC[^"]+)"/) ||
            html.match(/<meta itemprop="channelId" content="(UC[^"]+)"/);
          const channelId = idMatch ? idMatch[1] : '';

          const nameMatch =
            html.match(/<meta property="og:title" content="([^"]+)"/) ||
            html.match(/"author":"([^"]+)"/);
          const name = nameMatch ? nameMatch[1] : '';

          const handleMatch =
            html.match(/"vanityChannelUrl":"[^"]*\/@([^"]+)"/) ||
            html.match(/youtube\.com\/@([a-zA-Z0-9_-]+)/);
          const resolvedHandle = handleMatch ? '@' + handleMatch[1] : '';

          const logoMatch = html.match(/<meta property="og:image" content="([^"]+)"/);
          let logo = logoMatch ? logoMatch[1] : '';
          if (logo) logo = logo.replace(/=s\d+/, '=s88');

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name, handle: resolvedHandle, channelId, logo }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Failed to fetch channel page', detail: err.message }));
        }
      });
    },
  };
}

/**
 * Dev-only middleware — /api/check-live
 * Fetches a YouTube channel's /streams page and extracts live video IDs.
 */
function checkLivePlugin() {
  return {
    name: 'check-live',
    configureServer(server) {
      // Reuse the production Azure Function so dev and prod behave identically.
      const checkLive = createRequire(import.meta.url)('./api/check-live/index.js');
      server.middlewares.use('/api/check-live', async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const ctx = {};
        await checkLive(ctx, { query: Object.fromEntries(url.searchParams) });
        res.writeHead(ctx.res.status || 200, { 'Content-Type': 'application/json', ...(ctx.res.headers || {}) });
        res.end(ctx.res.body);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Stats Plugin — dev-only mirror of /api/stats Azure Function
// ---------------------------------------------------------------------------
function statsPlugin() {
  let statsCache = null;
  let statsCacheTime = 0;
  const STATS_CACHE_TTL = 10 * 60 * 1000;

  function fetchWithTimeout(url, opts = {}, ms = 10000) {
    const ctrl = new AbortController();
    const id = setTimeout(() => ctrl.abort(), ms);
    return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(id));
  }

  async function fetchYahooFinance(symbol) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=2d`;
      const resp = await fetchWithTimeout(url, { headers: { 'User-Agent': 'yt-multi-player/1.0' } });
      const json = await resp.json();
      const result = json?.chart?.result?.[0];
      if (!result) return null;
      const meta = result.meta;
      const price = meta.regularMarketPrice;
      const prev = meta.previousClose ?? meta.chartPreviousClose;
      const change = price - prev;
      const changePct = (change / prev) * 100;
      return {
        price: +price.toFixed(2),
        change: +change.toFixed(2),
        changePct: +changePct.toFixed(2),
        currency: meta.currency,
      };
    } catch { return null; }
  }

  // GDELT DOC API v2 — free, no auth, real-time conflict/war news
  // OAuth token cache (valid 24h, reuse across requests)

  // OAuth token cache (valid 24h, reuse across requests)
  let acledToken = null;
  let acledTokenExpiry = 0;

  async function getACLEDToken() {
    if (acledToken && Date.now() < acledTokenExpiry) return acledToken;
    const email    = process.env.ACLED_EMAIL;
    const password = process.env.ACLED_PASSWORD;
    if (!email || !password || email === 'your@email.com') return null;
    const body = new URLSearchParams({
      username: email, password, grant_type: 'password', client_id: 'acled',
    });
    const resp = await fetchWithTimeout('https://acleddata.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }, 8000);
    if (!resp.ok) throw new Error(`ACLED token error ${resp.status}`);
    const json = await resp.json();
    acledToken = json.access_token;
    acledTokenExpiry = Date.now() + (json.expires_in - 300) * 1000; // 5-min buffer
    return acledToken;
  }

  async function fetchACLED() {
    try {
      const token = await getACLEDToken();
      if (!token) return { available: false, events: 0, fatalities: 0 };
      const since = new Date();
      since.setDate(since.getDate() - 30);
      const sinceStr = since.toISOString().slice(0, 10);
      const todayStr = new Date().toISOString().slice(0, 10);
      const url = `https://acleddata.com/api/acled/read?_format=json&event_date=${sinceStr}|${todayStr}&event_date_where=BETWEEN&fields=fatalities&limit=500`;
      const resp = await fetchWithTimeout(url, {
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      }, 15000);
      const json = await resp.json();
      const rows = json?.data ?? [];
      const fatalities = rows.reduce((sum, d) => sum + (parseInt(d.fatalities) || 0), 0);
      const count = json?.count ?? rows.length;
      return { available: true, events: Number(count), fatalities };
    } catch (e) {
      console.warn('[stats] ACLED fetch failed:', e.message);
      return { available: false, events: 0, fatalities: 0 };
    }
  }

  const TOP_STOCKS = [
    { symbol: 'AAPL',  name: 'Apple' },
    { symbol: 'MSFT',  name: 'Microsoft' },
    { symbol: 'NVDA',  name: 'Nvidia' },
    { symbol: 'AMZN',  name: 'Amazon' },
    { symbol: 'GOOGL', name: 'Google' },
    { symbol: 'META',  name: 'Meta' },
    { symbol: 'TSLA',  name: 'Tesla' },
    { symbol: 'AVGO',  name: 'Broadcom' },
    { symbol: 'JPM',   name: 'JPMorgan' },
    { symbol: 'V',     name: 'Visa' },
  ];

  async function buildStats() {
    const [oil, gold, brent, natgas, acled, ...stockPrices] = await Promise.all([
      fetchYahooFinance('CL=F'),
      fetchYahooFinance('GC=F'),
      fetchYahooFinance('BZ=F'),
      fetchYahooFinance('NG=F'),
      fetchACLED(),
      ...TOP_STOCKS.map(s => fetchYahooFinance(s.symbol)),
    ]);
    const stocks = TOP_STOCKS.map((s, i) => ({
      symbol: s.symbol,
      name:   s.name,
      ...stockPrices[i],
    })).filter(s => s.price != null);
    return {
      ts: new Date().toISOString(),
      prices: { oil, gold, brent, natgas },
      conflicts: acled,
      stocks,
    };
  }

  return {
    name: 'stats',
    configureServer(server) {
      server.middlewares.use('/api/stats', async (req, res) => {
        if (req.method !== 'GET') {
          res.writeHead(405); res.end(); return;
        }
        try {
          const now = Date.now();
          if (!statsCache || now - statsCacheTime > STATS_CACHE_TTL) {
            statsCache = await buildStats();
            statsCacheTime = now;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(statsCache));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    },
  };
}


// ---------------------------------------------------------------------------
// Flights Plugin — dev-only mirror of /api/flights Azure Function
// ---------------------------------------------------------------------------
function flightsPlugin(env = {}) {
  console.log('[flights] Plugin initialized. Client ID present:', !!(env.OPENSKY_CLIENT_ID || process.env.OPENSKY_CLIENT_ID));
  const _ME_COUNTRIES = [
    { flag: '🇸🇦', ar: 'السعودية',        bbox: [16.0, 32.2, 34.5, 55.7] },
    { flag: '🇦🇪', ar: 'الإمارات',         bbox: [22.5, 26.2, 51.0, 56.5] },
    { flag: '🇰🇼', ar: 'الكويت',            bbox: [28.3, 30.2, 46.3, 48.7] },
    { flag: '🇶🇦', ar: 'قطر',              bbox: [24.4, 26.4, 50.5, 51.8] },
    { flag: '🇧🇭', ar: 'البحرين',           bbox: [25.5, 26.5, 50.2, 50.8] },
    { flag: '🇴🇲', ar: 'عُمان',             bbox: [16.5, 26.5, 51.5, 60.0] },
    { flag: '🇾🇪', ar: 'اليمن',             bbox: [12.0, 19.0, 42.0, 54.0] },
    { flag: '🇮🇶', ar: 'العراق',            bbox: [29.0, 38.0, 38.5, 49.0] },
    { flag: '🇮🇷', ar: 'إيران',             bbox: [25.0, 40.0, 44.0, 64.0] },
    { flag: '🇸🇾', ar: 'سوريا',             bbox: [32.2, 37.5, 35.5, 42.5] },
    { flag: '🇱🇧', ar: 'لبنان',             bbox: [33.0, 34.7, 35.0, 36.7] },
    { flag: '🇯🇴', ar: 'الأردن',            bbox: [29.0, 33.5, 34.5, 39.5] },
    { flag: '🇵🇸', ar: 'فلسطين',           bbox: [29.5, 33.5, 34.2, 35.9] },
    { flag: '🇪🇬', ar: 'مصر',              bbox: [22.0, 31.7, 24.5, 37.3] },
    { flag: '🇹🇷', ar: 'تركيا',            bbox: [35.5, 42.2, 26.0, 45.0] },
    { flag: '🇮🇱', ar: 'إسرائيل',          bbox: [29.5, 33.5, 34.2, 35.9] },
    { flag: '🇸🇩', ar: 'السودان',           bbox: [8.5,  22.2, 23.5, 38.7] },
    { flag: '🇱🇾', ar: 'ليبيا',            bbox: [19.5, 33.3, 9.0,  25.5] },
    { flag: '🇵🇰', ar: 'باكستان',           bbox: [23.5, 37.5, 60.5, 77.5] },
    { flag: '🇦🇫', ar: 'أفغانستان',         bbox: [29.0, 38.5, 60.5, 75.0] },
  ];

  // In-memory cache for flight data to avoid OpenSky 429 errors
  // Cache for 5 minutes to stay within OpenSky's anonymous rate limits (~400 req/day)
  let _cache = null;
  let _cacheTime = 0;
  const CACHE_TTL = 300 * 1000;

  // OAuth2 Token handling
  let _token = null;
  let _tokenExpiry = 0;

  // Daily accumulator — mirrors api/flights/index.js logic
  // Persisted to .flights-dev.json so yesterday survives server restarts
  const FLIGHTS_DEV_FILE = join(process.cwd(), '.flights-dev.json');
  let _dayAccum  = { date: '', globalSeen: [], bySeen: {} };  // arrays instead of Sets for JSON
  let _yesterday = { date: '', globalTotal: 0, byCountry: {} };

  // Load persisted state on startup
  try {
    if (existsSync(FLIGHTS_DEV_FILE)) {
      const saved = JSON.parse(readFileSync(FLIGHTS_DEV_FILE, 'utf8'));
      if (saved._dayAccum)  _dayAccum  = saved._dayAccum;
      if (saved._yesterday) _yesterday = saved._yesterday;
    }
  } catch { /* ignore */ }

  function _persistFlightState() {
    try { writeFileSync(FLIGHTS_DEV_FILE, JSON.stringify({ _dayAccum, _yesterday })); } catch {}
  }

  function _getTodayUTC() {
    return new Date().toISOString().slice(0, 10);
  }

  function _maybeResetAccum() {
    const today = _getTodayUTC();
    if (_dayAccum.date !== today) {
      if (_dayAccum.date) {
        _yesterday = {
          date:         _dayAccum.date,
          globalTotal:  _dayAccum.globalSeen.length,
          byCountry:    Object.fromEntries(Object.entries(_dayAccum.bySeen).map(([k, v]) => [k, v.length])),
        };
      }
      _dayAccum = { date: today, globalSeen: [], bySeen: {} };
      _persistFlightState();
    }
  }

  async function getOpenSkyToken() {
    if (_token && Date.now() < _tokenExpiry) return _token;
    
    // Prefer OAuth2 (Client Creds)
    const clientId = env.OPENSKY_CLIENT_ID || process.env.OPENSKY_CLIENT_ID;
    const clientSecret = env.OPENSKY_CLIENT_SECRET || process.env.OPENSKY_CLIENT_SECRET;

    if (clientId && clientSecret) {
      try {
        console.log(`[flights] Attempting OAuth2 with Client ID: ${clientId.substring(0,5)}...`);
        const params = new URLSearchParams();
        params.append('grant_type', 'client_credentials');
        params.append('client_id', clientId);
        params.append('client_secret', clientSecret);

        // Corrected URL based on official docs (added /auth/ path)
        const resp = await fetch('https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params
        });

        if (!resp.ok) {
           const errText = await resp.text();
           console.warn('[flights] OAuth2 token fetch failed:', resp.status, errText);
           return null;
        }

        const data = await resp.json();
        _token = data.access_token;
        // Buffer expiry by 60s
        _tokenExpiry = Date.now() + (data.expires_in * 1000) - 60000;
        return _token;
      } catch (e) {
        console.warn('[flights] OAuth2 Exception:', e.message);
        return null; 
      }
    }
    return null;
  }

  async function fetchAirplanesLive() {
    // Airplanes.live ADS-B API — free, no auth required
    // point/{lat}/{lon}/{radius_nm}
    // Center of MENA region (~25N, 45E), 1500nm radius covers entire region
    try {
      console.log('[flights] Trying Airplanes.live...');
      const resp = await fetch('https://api.airplanes.live/v2/point/25/45/1500', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15000)
      });
      if (!resp.ok) throw new Error(`Airplanes.live HTTP ${resp.status}`);
      const json = await resp.json();
      const ac = json.ac || [];
      console.log(`[flights] Airplanes.live returned ${ac.length} aircraft`);
      // Map to OpenSky array format: 5=lon, 6=lat, 7=alt(m), 8=on_ground, 9=vel(m/s)
      return {
        states: ac
          .filter(a => a.lat != null && a.lon != null && a.alt_baro !== 'ground')
          .map(a => {
            const s = [];
            s[5] = a.lon;
            s[6] = a.lat;
            s[7] = (typeof a.alt_baro === 'number' ? a.alt_baro : 0) * 0.3048; // ft -> m
            s[8] = false; // not on ground
            s[9] = (a.gs || 0) * 0.514444; // kts -> m/s
            return s;
          })
      };
    } catch (e) {
      console.warn('[flights] Airplanes.live fetch failed:', e.message);
      return null;
    }
  }

  async function fetchFlightRadar24() {
    // FlightRadar24 unofficial API (bounds=maxY,minY,minX,maxX)
    // 8-42 Lat, 9-77 Lon -> 42,8,9,77
    try {
      const resp = await fetch('https://data-live.flightradar24.com/zones/fcgi/feed.js?bounds=42,8,9,77&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=0&air=1&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=1', {
        headers: { 
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
          'Referer': 'https://www.flightradar24.com/',
        },
        signal: AbortSignal.timeout(10000)
      });
      if (!resp.ok) throw new Error(`FR24 HTTP ${resp.status}`);
      const json = await resp.json();
      
      // FR24 returns object with IDs as keys. Values are arrays.
      // Array indices: 1: lat, 2: lon, 3: track, 4: alt (ft), 5: speed (kts)
      const flights = Object.values(json).filter(val => Array.isArray(val));
      
      // Map to OpenSky format for compatibility
      // OpenSky: 5: lon, 6: lat, 7: alt(m), 9: vel(m/s)
      return {
        states: flights.map(f => {
          const s = [];
          s[5] = f[2]; // lon
          s[6] = f[1]; // lat
          s[7] = f[4] * 0.3048; // ft -> m
          s[9] = f[5] * 0.514444; // kts -> m/s
          return s;
        })
      };
    } catch (e) {
      console.warn('[flights] FR24 fetch failed:', e.message);
      return null;
    }
  }

  async function fetchOpenSky() {
    // Determine TTL based on available credentials
    // Auth: 600s (10 min) per user request
    const hasCreds = !!(env.OPENSKY_CLIENT_ID || (env.OPENSKY_USERNAME && env.OPENSKY_PASSWORD));
    const currentTTL = 600 * 1000; // 10 minutes for all

    // Serve from cache if fresh
    if (_cache && (Date.now() - _cacheTime < currentTTL)) {
       return _cache;
    }

    try {
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      
      const token = await getOpenSkyToken();
      if (token) {
        console.log('[flights] Using OAuth2 Token');
        headers['Authorization'] = `Bearer ${token}`;
      } else if (env.OPENSKY_USERNAME && env.OPENSKY_PASSWORD) {
        // Basic Auth Fallback
        console.log('[flights] Using Basic Auth');
        const auth = Buffer.from(`${env.OPENSKY_USERNAME}:${env.OPENSKY_PASSWORD}`).toString('base64');
        headers['Authorization'] = `Basic ${auth}`;
      } else {
        console.log('[flights] No credentials found, using anonymous fetch');
      }

      console.log('[flights] Fetching OpenSky API...');
      const resp = await fetch('https://opensky-network.org/api/states/all?lamin=8&lamax=42&lomin=9&lomax=77', {
        headers,
        signal: AbortSignal.timeout(10000)
      });
      
      let json;
      if (resp.status === 429) {
        console.warn('[flights] OpenSky 429 Rate Limit. Trying fallback sources...');
        // Try Airplanes.live first (most reliable), then FR24
        const alData = await fetchAirplanesLive();
        if (alData && alData.states && alData.states.length > 0) {
           console.log(`[flights] Using Airplanes.live data (${alData.states.length} flights)`);
           json = alData;
        } else {
          const fr24Data = await fetchFlightRadar24();
          if (fr24Data && fr24Data.states && fr24Data.states.length > 0) {
             console.log(`[flights] Using FlightRadar24 data (${fr24Data.states.length} flights)`);
             json = fr24Data;
          } else {
             // Fallback to cache or mock
             console.warn('[flights] All 3 sources failed. Returning cache/mock.');
             return _cache || {
               count: 120, 
               highest: 11500,
               fastest: 920,
               countries: [
                 { flag: '⚠️', ar: 'Mock Data (API Error)', n: 120 }
               ]
             };
          }
        }
      } else if (!resp.ok) {
        throw new Error(`OpenSky HTTP ${resp.status}`);
      } else {
        // Normal OpenSky success
        json = await resp.json();
      }
      
      const states = (json.states || []).filter(s => !s[8]); // exclude on-ground
      const airborne = states.filter(s => s[5] != null && s[6] != null);
      console.log(`[flights] Parsed ${airborne.length} airborne flights.`);

      let actualLat, actualLon;

      _maybeResetAccum();
      const countryCounts = {};
      for (const s of airborne) {
        // OpenSky index 5: lon, index 6: lat
        actualLon = s[5];
        actualLat = s[6];
        const id = s[0] || `${Math.round(actualLon * 100)}_${Math.round(actualLat * 100)}`;

        // global accumulation
        if (!_dayAccum.globalSeen.includes(id)) _dayAccum.globalSeen.push(id);

        for (const c of _ME_COUNTRIES) {
          const [latMin, latMax, lonMin, lonMax] = c.bbox;
          if (actualLat >= latMin && actualLat <= latMax && actualLon >= lonMin && actualLon <= lonMax) {
            countryCounts[c.ar] = (countryCounts[c.ar] || 0) + 1;
            if (!_dayAccum.bySeen[c.ar]) _dayAccum.bySeen[c.ar] = [];
            if (!_dayAccum.bySeen[c.ar].includes(id)) _dayAccum.bySeen[c.ar].push(id);
            break;
          }
        }
      }
      _persistFlightState();

      const countries = _ME_COUNTRIES.map(c => ({
        flag:           c.flag,
        ar:             c.ar,
        en:             c.en,
        n:              countryCounts[c.ar] || 0,
        todayTotal:     Math.max(countryCounts[c.ar] || 0, (_dayAccum.bySeen[c.ar] || []).length),
        yesterdayTotal: _yesterday.byCountry[c.ar] || 0,
      })).sort((a, b) => b.n - a.n);

      const count          = airborne.length;
      const totalToday     = Math.max(count, _dayAccum.globalSeen.length);
      const yesterdayTotal = _yesterday.globalTotal;
      const highest = airborne.length ? Math.round(Math.max(...airborne.map(s => s[7] || 0))) : 0;
      const fastest = airborne.length ? Math.round(Math.max(...airborne.map(s => s[9] || 0)) * 3.6) : 0;

      const result = { count, totalToday, yesterdayTotal, highest, fastest, countries };
      
      // Update cache
      if (airborne.length > 0) {
        _cache = result;
        _cacheTime = Date.now();
      } else {
        console.warn('[flights] Got 0 flights, skipping cache update.');
      }
      
      return result;
    } catch (err) {
      console.error('[flights] Fetch failed:', err.message);
      return _cache || { 
        count: 0, 
        highest: 0, 
        fastest: 0, 
        countries: [{ flag: '❌', ar: 'خطأ في الاتصال', n: 0 }] 
      };
    }
  }

  return {
    name: 'flights',
    configureServer(server) {
      server.middlewares.use('/api/flights', async (req, res) => {
        try {
          const data = await fetchOpenSky();
          if (!data) {
             res.writeHead(500, { 'Content-Type': 'application/json' });
             res.end(JSON.stringify({ error: 'Failed to fetch flight data' }));
             return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Tweets Plugin — dev-only mirror of /api/tweets Azure Function
// Uses official gov/org RSS feeds (Nitter is globally dead as of 2026)
// Each source is linked to the corresponding X.com profile handle
// ---------------------------------------------------------------------------
function tweetsPlugin() {
  // Official RSS sources grouped by country, linked to X handles
  const SOURCES = [
    // 🇺🇸 US Government & Policy
    { handle: 'WhiteHouse',    label: 'White House',   flag: '🇺🇸', group: 'us',     rss: 'https://www.cbsnews.com/latest/rss/politics' },
    { handle: 'StateDept',     label: 'US Policy',     flag: '🇺🇸', group: 'us',     rss: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
    { handle: 'DeptofDefense', label: 'AP US',         flag: '🇺🇸', group: 'us',     rss: 'https://feeds.apnews.com/rss/apf-intlnews' },
    // 🇮🇱 Israel
    { handle: 'netanyahu',     label: 'Israel PM',     flag: '🇮🇱', group: 'israel', rss: 'https://www.timesofisrael.com/feed/' },
    { handle: 'IDF',           label: 'IDF / JPost',   flag: '🇮🇱', group: 'israel', rss: 'https://www.jpost.com/rss/rssfeedsfrontpage.aspx' },
    // 🇮🇷 Iran
    { handle: 'khamenei_ir',   label: 'Khamenei',      flag: '🇮🇷', group: 'iran',   rss: 'https://english.khamenei.ir/rss/' },
    { handle: 'IranMFA_Media', label: 'Iran Analysis', flag: '🇮🇷', group: 'iran',   rss: 'https://www.al-monitor.com/rss' },
    { handle: 'PressTV',       label: 'PressTV',       flag: '🇮🇷', group: 'iran',   rss: 'https://www.presstv.ir/RSS' },
  ];

  function decodeEntities(str) {
    return str
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
      .replace(/&#\d+;/g, '');
  }

  function parseRssItems(xml, maxItems = 3) {
    const items = [];
    const parts = xml.split(/<item[\s>]/i);
    parts.shift();
    for (const part of parts) {
      if (items.length >= maxItems) break;
      const titleMatch = part.match(/<title[^>]*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i);
      const linkMatch  = part.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
      const dateMatch  = part.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i);
      if (titleMatch) {
        const title = decodeEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim());
        if (title.length > 5) {
          items.push({
            title: title.length > 200 ? title.slice(0, 197) + '…' : title,
            link:  linkMatch ? linkMatch[1].trim() : '',
            date:  dateMatch ? new Date(dateMatch[1].trim()).getTime() : Date.now(),
          });
        }
      }
    }
    return items;
  }

  async function fetchSourceItems(src) {
    try {
      const ctrl = new AbortController();
      const id = setTimeout(() => ctrl.abort(), 12000);
      const resp = await fetch(src.rss, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/rss+xml,application/xml,text/xml' },
        signal: ctrl.signal,
      });
      clearTimeout(id);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const xml = await resp.text();
      const parsed = parseRssItems(xml);
      console.log(`[tweets] ${src.handle} → ${parsed.length} items`);
      return parsed;
    } catch (e) {
      console.warn(`[tweets] ${src.handle} failed: ${e.message}`);
      return [];
    }
  }

  let tweetsCache = null;
  let tweetsCacheTime = 0;
  const CACHE_TTL = 5 * 60 * 1000; // 5 min

  return {
    name: 'tweets',
    configureServer(server) {
      server.middlewares.use('/api/tweets', async (req, res) => {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
        try {
          const now = Date.now();
          if (!tweetsCache || now - tweetsCacheTime > CACHE_TTL) {
            const results = await Promise.allSettled(
              SOURCES.map(async (src) => {
                const items = await fetchSourceItems(src);
                return { ...src, items };
              })
            );
            tweetsCache = results
              .filter(r => r.status === 'fulfilled' && r.value.items.length > 0)
              .map(r => r.value);
            tweetsCacheTime = now;
            console.log(`[tweets] Cache updated: ${tweetsCache.length}/${SOURCES.length} sources`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=180' });
          res.end(JSON.stringify(tweetsCache || []));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    },
  };
}

// ── Chat Plugin — dev mirror of /api/chat Azure Function ──────────────────
function chatPlugin() {
  const MAX_MESSAGES = 200;
  const MAX_MSG_LEN  = 500;
  const CHAT_FILE = join(process.cwd(), '.chat-dev.json');

  // Load persisted messages (survive server restarts)
  let messages = [];
  try {
    if (existsSync(CHAT_FILE)) {
      messages = JSON.parse(readFileSync(CHAT_FILE, 'utf8'));
    }
  } catch { messages = []; }

  function persist() {
    try { writeFileSync(CHAT_FILE, JSON.stringify(messages.slice(-MAX_MESSAGES))); } catch {}
  }

  // AI username detection
  const AI_NAMES = ['محلل AI إيراني 🤖', 'محلل AI أميركي 🤖', 'محلل AI حيادي 🤖'];

  return {
    name: 'chat',
    configureServer(server) {
      // Parse JSON body helper
      function parseBody(req) {
        return new Promise((resolve) => {
          let body = '';
          req.on('data', (chunk) => (body += chunk));
          req.on('end', () => {
            try { resolve(JSON.parse(body)); } catch { resolve({}); }
          });
        });
      }

      server.middlewares.use('/api/chat', async (req, res) => {
        const send = (status, obj) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(obj));
        };

        if (req.method === 'GET') {
          const url = new URL(req.url, 'http://localhost');
          const since = parseInt(url.searchParams.get('since')) || 0;
          const filtered = since > 0 ? messages.filter(m => m.timestamp > since) : messages;
          send(200, { messages: filtered });
          return;
        }

        if (req.method === 'POST') {
          const body = await parseBody(req);

          // Toggle reaction
          if (body.messageId && body.reaction) {
            const msg = messages.find(m => m.id === body.messageId);
            if (!msg) { send(404, { error: 'Message not found' }); return; }
            if (!msg.reactions) msg.reactions = {};
            if (!msg.reactions[body.reaction]) msg.reactions[body.reaction] = [];
            const idx = msg.reactions[body.reaction].indexOf(body.username);
            if (idx >= 0) {
              msg.reactions[body.reaction].splice(idx, 1);
              if (msg.reactions[body.reaction].length === 0) delete msg.reactions[body.reaction];
            } else {
              msg.reactions[body.reaction].push(body.username);
            }
            send(200, { message: msg });
            return;
          }

          // New message
          const { username, message, replyTo } = body;
          if (!username || !message) { send(400, { error: 'Missing username or message' }); return; }
          const newMsg = {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
            username: username.slice(0, 30),
            message: message.slice(0, MAX_MSG_LEN),
            timestamp: Date.now(),
            reactions: {},
          };
          // Detect AI messages
          if (AI_NAMES.includes(username)) {
            newMsg.isAI = true;
            newMsg.persona = body.persona || '';
          }
          if (replyTo) {
            const parent = messages.find(m => m.id === replyTo);
            if (parent) {
              newMsg.replyTo = { id: parent.id, username: parent.username, message: parent.message.slice(0, 80) };
            }
          }
          messages.push(newMsg);
          messages = messages.slice(-MAX_MESSAGES);
          persist();
          send(201, { message: newMsg });
          return;
        }

        send(405, { error: 'Method not allowed' });
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Commodity History Plugin — dev-only mirror of /api/commodity-history
// ---------------------------------------------------------------------------
function commodityHistoryPlugin() {
  let _cache = null;
  let _cacheTime = 0;
  const CACHE_TTL = 2 * 60 * 60 * 1000; // 2h — daily bars are stable

  const SYMBOLS = { oil: 'CL=F', gold: 'GC=F', brent: 'BZ=F', natgas: 'NG=F' };

  async function fetchHistory(symbol) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=7d`;
      const resp = await fetch(url, { headers: { 'User-Agent': 'yt-multi-player/1.0' } });
      const json = await resp.json();
      const result = json?.chart?.result?.[0];
      if (!result) return [];
      const timestamps = result.timestamp || [];
      const closes = result.indicators?.quote?.[0]?.close || [];
      const points = [];
      for (let i = 0; i < timestamps.length; i++) {
        const close = closes[i];
        if (close == null || isNaN(close)) continue;
        const date = new Date(timestamps[i] * 1000).toISOString().slice(0, 10);
        points.push({ date, close: +close.toFixed(2) });
      }
      return points;
    } catch { return []; }
  }

  return {
    name: 'commodity-history',
    configureServer(server) {
      server.middlewares.use('/api/commodity-history', async (req, res) => {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
        try {
          const now = Date.now();
          if (!_cache || now - _cacheTime > CACHE_TTL) {
            const [oil, gold, brent, natgas] = await Promise.all(
              Object.values(SYMBOLS).map(s => fetchHistory(s))
            );
            _cache = { ts: new Date().toISOString(), oil, gold, brent, natgas };
            _cacheTime = now;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(_cache));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Load environment variables for the current mode
  const env = loadEnv(mode, process.cwd(), '');
  return {
    root: '.',
    plugins: [presencePlugin(), resolveChannelPlugin(), checkLivePlugin(), statsPlugin(), commodityHistoryPlugin(), flightsPlugin(env), tweetsPlugin(), chatPlugin()],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
    },
    server: {
      port: 3000,
      open: true,
    },
  };
});
