/**
 * Azure Static Web Apps API function.
 * Fetches a YouTube channel's /streams page and extracts live video IDs.
 *
 * GET /api/check-live?handle=@SyriaTelevision
 * GET /api/check-live?channelId=UC...
 *
 * Returns: { videoId: "abc123", videoIds: ["abc123", "def456"] }
 */
const YT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

module.exports = async function (context, req) {
  const handle = req.query?.handle || '';
  const channelId = req.query?.channelId || '';

  if (!handle && !channelId) {
    context.res = { status: 400, body: JSON.stringify({ error: 'Missing handle or channelId parameter' }) };
    return;
  }

  // Build the /streams URL
  let streamsUrl;
  if (handle) {
    const h = handle.startsWith('@') ? handle : '@' + handle;
    streamsUrl = `https://www.youtube.com/${h}/streams`;
  } else {
    streamsUrl = `https://www.youtube.com/channel/${channelId}/streams`;
  }

  try {
    const [primary, html] = await Promise.all([
      fetchPrimaryLiveId(handle, channelId),
      fetch(streamsUrl, { headers: YT_HEADERS }).then((r) => r.text()).catch(() => ''),
    ]);

    const videoIds = extractLiveVideoIds(html);
    if (primary) {
      const i = videoIds.indexOf(primary);
      if (i > 0) videoIds.splice(i, 1);
      if (i !== 0) videoIds.unshift(primary);
    }

    context.res = {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' },
      body: JSON.stringify({
        videoId: videoIds[0] || '',
        videoIds,
      }),
    };
  } catch (err) {
    context.res = {
      status: 500,
      body: JSON.stringify({ error: 'Failed to fetch streams page', detail: err.message }),
    };
  }
};

/**
 * Extract live video IDs from YouTube channel page HTML.
 * Supports both the legacy videoRenderer format and the newer
 * lockupViewModel format (contentId + THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE).
 */
function extractLiveVideoIds(html) {
  const ids = [];
  const add = (id) => { if (id && /^[\w-]{11}$/.test(id) && !ids.includes(id)) ids.push(id); };
  const isLive = (s) => s.includes('BADGE_STYLE_LIVE') || s.includes('"style":"LIVE"') || s.includes('"isLive":true') || s.includes('"liveBadgeText"');

  try {
    const dataMatch = html.match(/var\s+ytInitialData\s*=\s*(\{.+?\});\s*<\/script>/s);
    if (dataMatch) {
      (function walk(node) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        // New format: lockupViewModel { contentId, contentType: LOCKUP_CONTENT_TYPE_VIDEO, ... }
        if (node.lockupViewModel && node.lockupViewModel.contentId) {
          if (isLive(JSON.stringify(node.lockupViewModel))) add(node.lockupViewModel.contentId);
          return;
        }
        // Legacy format: videoRenderer / gridVideoRenderer
        if (typeof node.videoId === 'string' && (node.thumbnailOverlays || node.badges || node.title)) {
          if (isLive(JSON.stringify(node))) add(node.videoId);
          return;
        }
        for (const k of Object.keys(node)) walk(node[k]);
      })(JSON.parse(dataMatch[1]));
    }
  } catch { /* fall through to regex */ }

  if (ids.length === 0) {
    const pat = /"contentId":"([\w-]{11})"[\s\S]{0,4000}?BADGE_STYLE_LIVE/g;
    let m;
    while ((m = pat.exec(html)) !== null) add(m[1]);
  }
  return ids;
}

/**
 * The channel's /live URL redirects (canonical link) to its primary live
 * broadcast. This is the most reliable signal for "the" live stream.
 */
async function fetchPrimaryLiveId(handle, channelId) {
  const base = handle
    ? `https://www.youtube.com/${handle.startsWith('@') ? handle : '@' + handle}`
    : `https://www.youtube.com/channel/${channelId}`;
  try {
    const res = await fetch(`${base}/live`, { headers: YT_HEADERS });
    const html = await res.text();
    const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/);
    if (m && /"isLiveContent":true/.test(html)) return m[1];
  } catch { /* ignore */ }
  return '';
}

module.exports.extractLiveVideoIds = extractLiveVideoIds;
