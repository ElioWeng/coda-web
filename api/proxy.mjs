// Coda 网页版服务端代理：同源转发汽水 / 波点接口，解决浏览器跨域拦截。
// 只转发白名单路由（见 vercel.json rewrites），不做开放代理：
// - 上游固定为 Folia 正式站已有的服务端接口，token 由上游服务端自己带，
//   本代理不接触、不转发、不回显任何 token / Cookie / 登录会话。
// - 波点请求体只保留白名单参数，session 一律丢弃（匿名调用，试听如实标注）。

const UPSTREAM = 'https://foliamusic.dpdns.org';
const TIMEOUT_MS = 25000;

function send(res, status, body, cache) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache || 'no-store',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body); } catch { return {}; }
    }
    return req.body;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

async function forward(res, upstreamPath, init, cache, base) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch((base || UPSTREAM) + upstreamPath, {
      ...init,
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'coda-web-proxy' },
    });
    const text = await r.text();
    // 上游应答原样透传（含错误码与错误信息），不加工、不塞入凭据。
    send(res, r.status, text, r.ok ? cache : 'no-store');
  } catch (e) {
    const timeout = e && e.name === 'AbortError';
    send(res, timeout ? 504 : 502, {
      error: timeout ? 'upstream_timeout' : 'upstream_unavailable',
      message: timeout ? '上游接口超时，稍后再试' : '上游接口暂时不可用',
    });
  } finally {
    clearTimeout(timer);
  }
}

const isDigits = (v) => typeof v === 'string' && /^\d{1,25}$/.test(v);
const clampInt = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
};

export default async function handler(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const route = url.searchParams.get('route') || '';

  if (route === 'health') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    return send(res, 200, { ok: true, proxy: 'coda-web', platforms: ['qishui', 'bodian', 'gd', 'qq', 'netease'] }, 'no-store');
  }

  // ---- 汽水：推荐歌单 / 歌单详情 ----
  if (route === 'qishui-recommend') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const q = new URLSearchParams();
    q.set('count', String(clampInt(url.searchParams.get('count'), 20, 1, 50)));
    const playlistId = url.searchParams.get('playlistId');
    if (playlistId !== null) {
      if (!isDigits(playlistId)) return send(res, 400, { error: 'invalid_request', message: 'playlistId 须为数字' });
      q.set('playlistId', playlistId);
      const pt = url.searchParams.get('playlistType');
      if (pt !== null && isDigits(pt)) q.set('playlistType', pt);
    }
    const cursor = url.searchParams.get('cursor');
    if (cursor !== null && /^\d{1,10}$/.test(cursor)) q.set('cursor', cursor);
    return forward(res, '/api/qishuiRecommend?' + q.toString(), { method: 'GET' }, 'private, max-age=60');
  }

  // ---- 汽水：关键词搜索（上游常回空，前端如实提示） ----
  if (route === 'qishui-search') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const kw = (url.searchParams.get('q') || '').slice(0, 100).trim();
    if (!kw) return send(res, 400, { error: 'invalid_request', message: '缺少搜索词' });
    const q = new URLSearchParams({ q: kw, limit: String(clampInt(url.searchParams.get('limit'), 20, 1, 30)) });
    return forward(res, '/api/qishuiSearch?' + q.toString(), { method: 'GET' }, 'private, max-age=60');
  }

  // ---- 汽水：曲目详情 / 播放地址 / 歌词 / 分享链接解析 ----
  if (route === 'qishui-track') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const id = url.searchParams.get('id');
    const shareUrl = url.searchParams.get('shareUrl');
    if (shareUrl) {
      let host = '';
      try { host = new URL(shareUrl).hostname; } catch { /* 落到下面报错 */ }
      const okHost = host === 'qishui.douyin.com' || host.endsWith('.qishui.douyin.com')
        || host === 'music.douyin.com' || host.endsWith('.music.douyin.com');
      if (!okHost || shareUrl.length > 500) {
        return send(res, 400, { error: 'invalid_share_url', message: '只认汽水音乐分享链接' });
      }
      return forward(res, '/api/track?shareUrl=' + encodeURIComponent(shareUrl), { method: 'GET' });
    }
    if (!isDigits(id || '')) return send(res, 400, { error: 'invalid_request', message: '曲目 id 须为数字' });
    return forward(res, '/api/track?provider=qishui&id=' + encodeURIComponent(id), { method: 'GET' });
  }

  // ---- 波点：搜索 / 播放地址 / 歌词（匿名，试听如实标注） ----
  if (route === 'bodian-search' || route === 'bodian-audio' || route === 'bodian-lyrics') {
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
    const body = await readBody(req);
    const params = (body && typeof body === 'object' && body.params && typeof body.params === 'object') ? body.params : {};
    let clean;
    let upstream;
    if (route === 'bodian-search') {
      const query = String(params.query || '').slice(0, 100).trim();
      if (!query) return send(res, 400, { error: 'invalid_request', message: '缺少搜索词' });
      clean = { query, limit: clampInt(params.limit, 30, 1, 50), offset: clampInt(params.offset, 0, 0, 1000) };
      upstream = '/api/bodian/search';
    } else {
      const id = String(params.id || '');
      if (!isDigits(id)) return send(res, 400, { error: 'invalid_request', message: '歌曲 id 须为数字' });
      clean = { id };
      if (route === 'bodian-audio') {
        clean.quality = ['standard', 'high', 'lossless', 'hires'].includes(params.quality) ? params.quality : 'standard';
        if (typeof params.freeSign === 'string' && params.freeSign.length <= 200) clean.freeSign = params.freeSign;
        upstream = '/api/bodian/audio';
      } else {
        upstream = '/api/bodian/lyrics';
      }
    }
    // session 固定为 null：不转发任何登录会话。
    return forward(res, upstream, { method: 'POST', body: JSON.stringify({ params: clean, session: null }) },
      route === 'bodian-lyrics' ? 'private, max-age=300' : 'no-store');
  }


  // ---- 网易云搜索代理（cloudsearch：结果直接带封面地址，省封面请求）----
  if (route === 'netease-search') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const kw = (url.searchParams.get('kw') || '').slice(0, 100).trim();
    if (!kw) return send(res, 400, { error: 'invalid_request', message: '缺少搜索词' });
    const q = new URLSearchParams({
      keywords: kw,
      limit: String(clampInt(url.searchParams.get('limit'), 30, 1, 50)),
    });
    return forward(res, '/api/music-data/cloudsearch?' + q.toString(), { method: 'GET' }, 'private, max-age=120');
  }

  // ---- GD 音乐接口代理（网易云/JOOX 等搜索、播放地址、歌词、封面、歌单）----
  // 手机只连本站域名，避免直连上游在移动网络下不稳定；参数白名单校验。
  if (route === 'gd') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const types = url.searchParams.get('types') || '';
    const source = url.searchParams.get('source') || '';
    if (!['search','url','pic','lyric','playlist'].includes(types)) return send(res, 400, { error: 'invalid_request' });
    if (!['netease','joox','kugou','kuwo','bilibili','tencent'].includes(source)) return send(res, 400, { error: 'invalid_request' });
    const q = new URLSearchParams({ types, source });
    for (const k of ['id','name','count','pages','br','size']) {
      const v = url.searchParams.get(k);
      if (v !== null) {
        if (v.length > 200) return send(res, 400, { error: 'invalid_request' });
        q.set(k, v);
      }
    }
    return forward(res, '/api.php?' + q.toString(), { method: 'GET' },
      types === 'url' ? 'no-store' : 'private, max-age=120', 'https://music-api.gdstudio.xyz');
  }

  // ---- QQ 音乐接口代理（搜索 / 播放链接，白名单路径）----
  if (route === 'qq') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    const path = url.searchParams.get('path') || '';
    if (!/^\/music\/tencent\/(search\/song|song\/link)\?[^#]{1,300}$/.test(path)) {
      return send(res, 400, { error: 'invalid_request' });
    }
    return forward(res, path, { method: 'GET' }, 'no-store', 'https://api.vkeys.cn');
  }


  // ---- 封面图片代理（直连封面域名不通时兜底，白名单域名）----
  if (route === 'img') {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
    let target;
    try { target = new URL(url.searchParams.get('url') || ''); } catch { return send(res, 400, { error: 'invalid_request' }); }
    const okSuffix = ['.126.net','.gtimg.cn','.qpic.cn','.mzstatic.com','.dzcdn.net','.kuwo.cn','.hdslb.com','.kugou.com','.douyinpic.com','.byteimg.com','.douyinvod.com','.qq.com','.y.qq.com','.sinaimg.cn'];
    if (target.protocol !== 'https:' || !okSuffix.some((sfx) => target.hostname.endsWith(sfx))) {
      return send(res, 400, { error: 'invalid_request' });
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const r = await fetch(target.toString(), { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15', 'Referer': target.origin + '/', 'Accept': 'image/avif,image/webp,image/*,*/*;q=0.8' } });
      if (!r.ok) return send(res, 502, { error: 'upstream_unavailable' });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 3 * 1024 * 1024) return send(res, 502, { error: 'too_large' });
      res.writeHead(200, {
        'Content-Type': r.headers.get('content-type') || 'image/jpeg',
        'Cache-Control': 'public, max-age=604800, s-maxage=2592000, stale-while-revalidate=86400',
      });
      return res.end(buf);
    } catch {
      return send(res, 502, { error: 'upstream_unavailable' });
    } finally { clearTimeout(timer); }
  }

  return send(res, 404, { error: 'unknown_route', message: '未知代理路由' });
}
