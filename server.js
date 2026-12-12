import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8000);
const HOST = '0.0.0.0';
const MAX_HTML_BYTES = 3_000_000;
const FETCH_TIMEOUT_MS = 20_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const PRIVATE_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)|\.(local|internal)$/i;

function sameContract(overrides) {
  return {
    url: '',
    final_url: '',
    status: 0,
    engine: 'node',
    title: '',
    description: '',
    headings: [],
    links: [],
    items: [],
    text: '',
    elapsed_ms: 0,
    ...overrides
  };
}

function normalizeUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('缺少 url 参数');
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error('url 格式不正确，需要完整的 http/https 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http/https 协议');
  }
  if (PRIVATE_HOST.test(parsed.hostname)) {
    throw new Error('不允许抓取内网或本机地址');
  }
  return parsed.toString();
}

function decodeBody(buffer, contentType) {
  const charset = /charset=([\w-]+)/i.exec(contentType || '')?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset.toLowerCase()).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function absolutize(href, base) {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

async function fetchPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
      }
    });
    const raw = Buffer.from(await res.arrayBuffer());
    const body = raw.subarray(0, MAX_HTML_BYTES);
    return {
      status: res.status,
      finalUrl: res.url || url,
      html: decodeBody(body, res.headers.get('content-type'))
    };
  } finally {
    clearTimeout(timer);
  }
}

function extract(html, pageUrl, selector, limit) {
  const $ = cheerio.load(html);

  const title = $('title').first().text().trim();
  const description = ($('meta[name="description"]').attr('content') || '').trim();

  const headings = $('h1, h2, h3')
    .slice(0, 30)
    .map((_, el) => ({
      level: Number(el.tagName.replace('h', '')),
      text: $(el).text().replace(/\s+/g, ' ').trim()
    }))
    .get()
    .filter((h) => h.text);

  const seen = new Set();
  const links = [];
  $('a[href]').each((_, el) => {
    if (links.length >= 80) return false;
    const href = absolutize(($(el).attr('href') || '').trim(), pageUrl);
    if (!href || href.startsWith('javascript:') || href.startsWith('#')) return;
    if (seen.has(href)) return;
    seen.add(href);
    links.push({ text: $(el).text().replace(/\s+/g, ' ').trim().slice(0, 120), href });
  });

  const items = [];
  if (selector) {
    $(selector)
      .slice(0, limit)
      .each((_, el) => {
        const node = $(el);
        items.push({
          text: node.text().replace(/\s+/g, ' ').trim().slice(0, 500),
          href: node.attr('href') ? absolutize(node.attr('href'), pageUrl) : '',
          src: node.attr('src') ? absolutize(node.attr('src'), pageUrl) : ''
        });
      });
  }

  $('script, style, noscript, template').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim().slice(0, 4000);

  return { title, description, headings, links, items, text };
}

async function scrape({ url, selector, limit }) {
  const started = Date.now();
  const target = normalizeUrl(url);
  const page = await fetchPage(target);
  const data = extract(page.html, page.finalUrl, selector, limit);
  return sameContract({
    url: target,
    final_url: page.finalUrl,
    status: page.status,
    ...data,
    elapsed_ms: Date.now() - started
  });
}

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
}

function readBody(req, maxBytes = 200_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, relative);
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache'
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, { ok: true, engine: 'node', uptime_s: Math.round(process.uptime()) });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/scrape') {
    try {
      const raw = await readBody(req);
      const payload = raw ? JSON.parse(raw) : {};
      const limit = Math.min(Math.max(Number(payload.limit) || 20, 1), 200);
      const selector = typeof payload.selector === 'string' ? payload.selector.trim().slice(0, 200) : '';
      const result = await scrape({ url: payload.url, selector, limit });
      sendJson(res, 200, { ok: true, data: result });
    } catch (error) {
      const message = error?.name === 'AbortError' ? '抓取超时' : error?.message || '抓取失败';
      const code = /url|协议|地址/.test(message) ? 400 : 502;
      sendJson(res, code, { ok: false, error: message });
    }
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res);
    return;
  }

  sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
});

server.listen(PORT, HOST, () => {
  console.log(`scrapling-crawler-service (node engine) listening on http://${HOST}:${PORT}`);
});
