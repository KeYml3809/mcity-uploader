const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;

// --- Подключение к общей БД PostgreSQL / Supabase ---
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : undefined,
});

const uploadsRoot = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadsRoot, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));
app.use('/uploads', express.static(uploadsRoot));

const SUPABASE_GATEWAY_URL = String(
  process.env.SUPABASE_URL || 'https://frxftmxdmjttldtrplmh.supabase.co'
).replace(/\/+$/, '');
const SUPABASE_GATEWAY_KEY = String(
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZyeGZ0bXhkbWp0dGxkdHJwbG1oIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQwNTI0NjksImV4cCI6MjEwOTYyODQ2OX0.bPTHLP1_rETAwjlrlDEX9eX-vyqxfuDAqWy1H1UcTVA'
).trim();

// --- Проверка секретного ключа связи с Сервером 1 ---
const WORKER_SECRET = String(process.env.WORKER_SECRET || '').trim();
const REQUEST_TIMEOUT_MS = Math.max(1000, Number(process.env.FETCH_TIMEOUT_MS || 15000) || 15000);

// --- Запасной Playwright Browser Proxy (обход Cloudflare / SPA) с приоритетом для ботов по ссылкам (#4-#5-#6) ---
const BROWSER_PROXY_URL = String(process.env.BROWSER_PROXY_URL || '').trim().replace(/\/+$/, '');
const BROWSER_PROXY_SECRET = String(process.env.BROWSER_PROXY_SECRET || '').trim();
const BROWSER_PROXY_MAX_CONCURRENCY = Math.max(1, Math.min(3, Number(process.env.BROWSER_PROXY_MAX_CONCURRENCY || 2) || 2));

let browserProxyActive = 0;
const browserProxyQueue = []; // { priority, fn, resolve, reject }

function runWithBrowserProxyPriority(priority, taskFn) {
  return new Promise((resolve, reject) => {
    browserProxyQueue.push({ priority: Number(priority) || 0, fn: taskFn, resolve, reject });
    // Боты по ссылкам (priority >= 10) всегда идут впереди автоимпорта (priority = 1)
    browserProxyQueue.sort((a, b) => b.priority - a.priority);
    drainBrowserProxyQueue();
  });
}

function drainBrowserProxyQueue() {
  while (browserProxyActive < BROWSER_PROXY_MAX_CONCURRENCY && browserProxyQueue.length > 0) {
    const next = browserProxyQueue.shift();
    browserProxyActive++;
    Promise.resolve()
      .then(() => next.fn())
      .then(next.resolve, next.reject)
      .finally(() => {
        browserProxyActive = Math.max(0, browserProxyActive - 1);
        drainBrowserProxyQueue();
      });
  }
}

function isCloudflareOrAntiBotHtml(html) {
  const s = String(html || '');
  if (!s || s.length < 180) return false;
  const sample = s.slice(0, 6000);
  return (
    /<title[^>]*>[^<]*(?:just a moment|attention required|checking your browser|ddos-guard|access denied|cloudflare|подождите)/i.test(sample) ||
    /cf-browser-verification|challenge-platform|__cf_chl_|turnstile|ddos-guard/i.test(sample)
  );
}

async function fetchHtmlViaBrowserProxy(targetUrl, { scroll = false, priority = 10 } = {}) {
  if (!BROWSER_PROXY_URL) return null;
  return runWithBrowserProxyPriority(priority, async () => {
    const headers = { 'Content-Type': 'application/json' };
    if (BROWSER_PROXY_SECRET) headers['X-Proxy-Secret'] = BROWSER_PROXY_SECRET;
    const res = await fetchWithTimeout(`${BROWSER_PROXY_URL}/api/render-html`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: targetUrl, scroll: Boolean(scroll) }),
    }, 65000);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.html) {
      throw new Error(data?.error || `BrowserProxy render-html HTTP ${res.status}`);
    }
    return { html: String(data.html), url: String(data.url || targetUrl), title: String(data.title || '') };
  });
}

async function extractChapterPagesViaBrowserProxy(targetUrl, { priority = 10 } = {}) {
  if (!BROWSER_PROXY_URL) return null;
  return runWithBrowserProxyPriority(priority, async () => {
    const headers = { 'Content-Type': 'application/json' };
    if (BROWSER_PROXY_SECRET) headers['X-Proxy-Secret'] = BROWSER_PROXY_SECRET;
    const res = await fetchWithTimeout(`${BROWSER_PROXY_URL}/api/import-chapter`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: targetUrl }),
    }, 75000);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !Array.isArray(data.pages)) {
      throw new Error(data?.error || `BrowserProxy import-chapter HTTP ${res.status}`);
    }
    return {
      pages: data.pages.filter(Boolean),
      title: String(data.title || ''),
      finalUrl: String(data.finalUrl || targetUrl),
    };
  });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Таймаут запроса (${timeoutMs} мс)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      ok: true,
      role: 'uploader-worker',
      botsCount: TG_ACTIVE_BOTS.length,
      activeBots: TG_ACTIVE_BOTS.map((b) => b.botIndex),
      linkDownloadBots: getLinkDownloadBots().map((b) => b.botIndex),
      linkBotAssignments: typeof mangaHubJobBotMap !== 'undefined'
        ? Array.from(mangaHubJobBotMap.entries()).map(([jobId, botIndex]) => ({ jobId, botIndex }))
        : [],
      batchChapters: typeof MANGA_HUB_BATCH_CHAPTERS !== 'undefined' ? MANGA_HUB_BATCH_CHAPTERS : 50,
      browserProxyConfigured: Boolean(BROWSER_PROXY_URL),
      browserProxyActive,
      browserProxyQueued: browserProxyQueue.length,
      unavailableBots: Array.from(tgUnavailableBots.entries())
        .filter(([, info]) => info.retryAt > Date.now())
        .map(([botIndex, info]) => ({ botIndex, reason: info.reason })),
      workerActive: typeof mangaHubDownloadWorkerActive !== 'undefined' ? mangaHubDownloadWorkerActive : false,
      activeJobs: typeof mangaHubActiveJobIds !== 'undefined' ? mangaHubActiveJobIds.size : 0,
    });
  } catch (err) {
    console.error('GET /health:', err);
    res.status(500).json({ ok: false, error: 'Database connection error' });
  }
});

// Защита всех /api/* маршрутов заголовком X-Worker-Secret (если задан WORKER_SECRET)
app.use('/api', (req, res, next) => {
  if (!WORKER_SECRET) return next();
  const provided = String(req.headers['x-worker-secret'] || '').trim();
  if (provided !== WORKER_SECRET) {
    return res.status(403).json({ success: false, error: 'Forbidden: invalid X-Worker-Secret' });
  }
  return next();
});

// --- Пул из 6 Telegram-ботов (Боты #1-#3 автоимпорт, Боты #4-#5-#6 выделены на параллельную загрузку по ссылкам: 1 бот = 1 тайтл) ---
const TG_BOT_TOKENS = [
  process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '',
  process.env.TELEGRAM_BOT_TOKEN_2 || '',
  process.env.TELEGRAM_BOT_TOKEN_3 || '',
  process.env.TELEGRAM_BOT_TOKEN_4 || '',
  process.env.TELEGRAM_BOT_TOKEN_5 || process.env.TELEGRAM_LINK_BOT_TOKEN_1 || '',
  process.env.TELEGRAM_BOT_TOKEN_6 || process.env.TELEGRAM_LINK_BOT_TOKEN_2 || '',
].map((t) => String(t || '').trim());

const TG_ACTIVE_BOTS = TG_BOT_TOKENS
  .map((token, idx) => ({ botIndex: idx + 1, token }))
  .filter((b) => Boolean(b.token));

const TG_BOT_TOKEN = TG_ACTIVE_BOTS[0]?.token || '';
const TG_STORAGE_CHAT_ID = String(
  process.env.TELEGRAM_STORAGE_CHAT_ID || process.env.TELEGRAM_CHAT_ID || process.env.CHAT_ID || ''
).trim();
const tgMediaDir = path.join(uploadsRoot, 'tg-media');
fs.mkdirSync(tgMediaDir, { recursive: true });

let tgBotRoundRobinCursor = 0;
const tgUnavailableBots = new Map(); // botIndex -> { reason, disabledAt, retryAt }
const TG_BOT_UNAVAILABLE_TTL_MS = 10 * 60 * 1000; // 10 мин до повторной проверки недоступного бота
let tgChatCooldownUntil = 0; // Общая пауза для чата при 429 Too Many Requests

const tgSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTelegramBotAvailable(botIndex) {
  const info = tgUnavailableBots.get(botIndex);
  if (!info) return true;
  if (Date.now() >= info.retryAt) {
    tgUnavailableBots.delete(botIndex);
    return true;
  }
  return false;
}

function markTelegramBotUnavailable(botIndex, reason) {
  const prev = tgUnavailableBots.get(botIndex);
  const now = Date.now();
  tgUnavailableBots.set(botIndex, {
    reason: String(reason || 'chat not found'),
    disabledAt: new Date(now).toISOString(),
    retryAt: now + TG_BOT_UNAVAILABLE_TTL_MS,
  });
  if (!prev || now >= prev.retryAt) {
    console.warn(`[TG Pool] Бот #${botIndex} временно отключён на 10 мин (${reason}) — загрузка переключена на рабочие боты.`);
  }
}

function getAvailableTelegramBots() {
  const healthy = TG_ACTIVE_BOTS.filter((b) => isTelegramBotAvailable(b.botIndex));
  return healthy.length > 0 ? healthy : TG_ACTIVE_BOTS;
}

// Боты для загрузки по ссылкам: выделенные Боты #4, #5, #6 (работают параллельно по разным тайтлам: 1 бот = 1 задача)
function getLinkDownloadBots() {
  const healthy = getAvailableTelegramBots();
  const dedicated = healthy
    .filter((b) => b.botIndex >= 4)
    .sort((a, b) => a.botIndex - b.botIndex);
  if (dedicated.length > 0) {
    return dedicated;
  }
  return healthy;
}

function getTelegramBotTokenByIndex(botIndex) {
  const idx = Math.max(1, Math.min(TG_BOT_TOKENS.length, Number(botIndex) || 1));
  return TG_BOT_TOKENS[idx - 1] || TG_BOT_TOKEN || '';
}

function pickTelegramBot(preferredSlot = null) {
  const pool = getAvailableTelegramBots();
  if (pool.length === 0) return null;
  if (preferredSlot != null && Number.isFinite(Number(preferredSlot))) {
    const rawSlot = ((Math.floor(Number(preferredSlot)) % TG_ACTIVE_BOTS.length) + TG_ACTIVE_BOTS.length) % TG_ACTIVE_BOTS.length;
    const preferred = TG_ACTIVE_BOTS[rawSlot];
    if (preferred && isTelegramBotAvailable(preferred.botIndex)) {
      return preferred;
    }
    return pool[rawSlot % pool.length];
  }
  const picked = pool[tgBotRoundRobinCursor % pool.length];
  tgBotRoundRobinCursor = (tgBotRoundRobinCursor + 1) % 1000000;
  return picked;
}

function buildTelegramProxyUrl(fileId, botIndex = 1) {
  const fid = encodeURIComponent(String(fileId || ''));
  return Number(botIndex) > 1
    ? `/api/proxy-image?file_id=${fid}&bot=${Number(botIndex)}`
    : `/api/proxy-image?file_id=${fid}`;
}

function parseBase64Payload(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const match = raw.match(/^data:([^;]+);base64,(.+)$/s);
  if (match) {
    return {
      mimeType: match[1].trim(),
      buffer: Buffer.from(match[2], 'base64'),
    };
  }
  return {
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(raw, 'base64'),
  };
}

function parseTelegramRetryAfterSec(tgJson, desc = '') {
  const fromParam = Number(tgJson?.parameters?.retry_after);
  if (Number.isFinite(fromParam) && fromParam > 0) {
    return Math.min(60, Math.max(1, Math.ceil(fromParam)));
  }
  const m = String(desc || '').match(/retry\s+after\s+(\d+)/i);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(60, Math.max(1, Math.ceil(parsed)));
    }
  }
  return 3;
}

function isTelegramBotAccessError(status, desc = '') {
  return status === 401 || status === 403 || /chat not found|bot was kicked|bot was blocked|not enough rights|have no rights|unauthorized|need administrator rights/i.test(String(desc || ''));
}

async function uploadBufferToTelegram(buffer, fileName, mimeType, options = {}) {
  if (TG_ACTIVE_BOTS.length === 0 || !TG_STORAGE_CHAT_ID) return null;

  const forceDocument = Boolean(options && options.asDocument);
  const isVideo = !forceDocument && (/^video\//i.test(mimeType || '') || /\.(mp4|webm|mov)$/i.test(fileName || ''));
  const isImage = !forceDocument && /^image\//i.test(mimeType || '') && !/gif/i.test(mimeType || '');
  const endpoint = forceDocument ? 'sendDocument' : (isVideo ? 'sendVideo' : (isImage ? 'sendPhoto' : 'sendDocument'));
  const fieldName = forceDocument ? 'document' : (isVideo ? 'video' : (isImage ? 'photo' : 'document'));

  const safeUploadName = forceDocument
    ? String(fileName || 'page.jpg').replace(/\.webp$/i, '.jpg')
    : (fileName || 'upload.bin');
  const uploadMime = forceDocument
    ? (String(mimeType || '').toLowerCase() === 'image/webp' ? 'image/jpeg' : (mimeType || 'image/jpeg'))
    : (mimeType || 'application/octet-stream');

  const firstBot = pickTelegramBot(options?.botSlot ?? null);
  const botQueue = [];
  if (firstBot) botQueue.push(firstBot);
  for (const b of getAvailableTelegramBots()) {
    if (!botQueue.some((x) => x.botIndex === b.botIndex)) botQueue.push(b);
  }
  // На случай если все боты были помечены недоступными — даём шанс остальным
  for (const b of TG_ACTIVE_BOTS) {
    if (!botQueue.some((x) => x.botIndex === b.botIndex)) botQueue.push(b);
  }

  let lastErr = null;
  let botIdxCursor = 0;
  let rateLimitRetries = 0;
  let networkRetries = 0;
  const maxRateLimitRetries = 3;

  while (botIdxCursor < botQueue.length) {
    const bot = botQueue[botIdxCursor];

    // Если канал на паузе из-за 429 — дожидаемся окончания паузы перед отправкой
    const waitCooldown = tgChatCooldownUntil - Date.now();
    if (waitCooldown > 0) {
      await tgSleep(Math.min(waitCooldown, 65000));
    }

    const form = new FormData();
    form.append('chat_id', TG_STORAGE_CHAT_ID);
    const blob = new Blob([buffer], { type: uploadMime });
    form.append(fieldName, blob, safeUploadName);

    let tgRes;
    try {
      tgRes = await fetchWithTimeout(`https://api.telegram.org/bot${bot.token}/${endpoint}`, {
        method: 'POST',
        body: form,
      }, Math.max(REQUEST_TIMEOUT_MS, 15000));
    } catch (netErr) {
      lastErr = new Error(`[Bot #${bot.botIndex}] ${netErr.message || netErr}`);
      if (networkRetries < 2) {
        networkRetries += 1;
        await tgSleep(1500);
        continue;
      }
      botIdxCursor += 1;
      networkRetries = 0;
      continue;
    }

    const tgJson = await tgRes.json().catch(() => null);
    if (tgRes.ok && tgJson && tgJson.ok && tgJson.result) {
      // Если бот успешно отправил файл — снимаем пометку недоступности, если она была
      tgUnavailableBots.delete(bot.botIndex);
      const r = tgJson.result;
      const fid =
        (r.video && r.video.file_id) ||
        (r.document && r.document.file_id) ||
        (r.animation && r.animation.file_id) ||
        (Array.isArray(r.photo) && r.photo.length > 0 ? r.photo[r.photo.length - 1].file_id : null);
      if (fid) return { fileId: fid, botIndex: bot.botIndex };
      return null;
    }

    const desc = (tgJson && tgJson.description) || `Telegram ${endpoint} failed (HTTP ${tgRes.status})`;
    lastErr = new Error(`[Bot #${bot.botIndex}] ${desc}`);

    // 1. chat not found / нет прав -> помечаем бота недоступным и сразу переключаемся на рабочего бота
    if (isTelegramBotAccessError(tgRes.status, desc)) {
      markTelegramBotUnavailable(bot.botIndex, desc);
      botIdxCursor += 1;
      continue;
    }

    // 2. 429 Too Many Requests: retry after N -> ждём (N + 1) секунд и повторяем до 3 раз
    if (tgRes.status === 429 || /too many requests|retry after/i.test(desc)) {
      if (rateLimitRetries < maxRateLimitRetries) {
        rateLimitRetries += 1;
        const retrySec = parseTelegramRetryAfterSec(tgJson, desc);
        const waitMs = (retrySec + 1) * 1000;
        tgChatCooldownUntil = Math.max(tgChatCooldownUntil, Date.now() + waitMs);
        console.warn(`[TG 429 Bot #${bot.botIndex}] Лимит Telegram: пауза ${retrySec + 1}с (попытка ${rateLimitRetries}/${maxRateLimitRetries})`);
        await tgSleep(waitMs);
        continue;
      }
      // Если после 3 пауз всё ещё 429 — пробуем следующего бота
      botIdxCursor += 1;
      rateLimitRetries = 0;
      continue;
    }

    throw lastErr;
  }

  if (lastErr) throw lastErr;
  return null;
}

// Кэш file_path из Telegram на 30 минут, чтобы не дёргать getFile на каждый просмотр страницы
const tgFilePathCache = new Map();
const TG_FILE_PATH_TTL_MS = 30 * 60 * 1000;

async function resolveTelegramFilePath(botToken, botIndex, rawFileId) {
  const cacheKey = `${botIndex}:${rawFileId}`;
  const cached = tgFilePathCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, filePath: cached.filePath };
  }
  const infoRes = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(rawFileId)}`);
  const infoJson = await infoRes.json().catch(() => null);
  if (!infoRes.ok || !infoJson || !infoJson.ok || !infoJson.result || !infoJson.result.file_path) {
    return { ok: false, description: (infoJson && infoJson.description) || undefined };
  }
  if (tgFilePathCache.size > 5000) {
    const firstKey = tgFilePathCache.keys().next().value;
    if (firstKey) tgFilePathCache.delete(firstKey);
  }
  tgFilePathCache.set(cacheKey, {
    filePath: infoJson.result.file_path,
    expiresAt: Date.now() + TG_FILE_PATH_TTL_MS,
  });
  return { ok: true, filePath: infoJson.result.file_path };
}

// Загрузка страниц главы: либо через 1 выделенного бота (fixedBotSlot), либо через ботов для ссылок (#5, #6 и др.)
async function mirrorPagesInParallel(rawPages, buildTagFn, refererUrl, options = {}) {
  const list = Array.isArray(rawPages) ? rawPages.filter(Boolean) : [];
  if (!list.length) return [];
  const hasFixedBot = options.fixedBotSlot != null && Number.isFinite(Number(options.fixedBotSlot));
  const linkPool = options.preferLinkBots ? getLinkDownloadBots() : getAvailableTelegramBots();
  const activePool = linkPool.length > 0 ? linkPool : TG_ACTIVE_BOTS;
  const concurrency = hasFixedBot ? 1 : Math.max(1, Math.min(6, activePool.length || 1));
  const stored = new Array(list.length).fill('');
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const isVk = Boolean(options.isVk);
  const pauseMs = Math.max(80, Number(options.pauseMs ?? 180));
  const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : null;

  for (let start = 0; start < list.length; start += concurrency) {
    if (shouldAbort && shouldAbort()) break;
    const batch = [];
    for (let offset = 0; offset < concurrency && start + offset < list.length; offset++) {
      const idx = start + offset;
      const tag = buildTagFn(idx);
      let botSlot = offset;
      if (hasFixedBot) {
        botSlot = Number(options.fixedBotSlot);
      } else if (activePool.length > 0) {
        const chosenBot = activePool[offset % activePool.length];
        const foundSlot = TG_ACTIVE_BOTS.findIndex((b) => b.botIndex === chosenBot.botIndex);
        botSlot = foundSlot >= 0 ? foundSlot : offset;
      }
      const task = (async () => {
        const tgUrl = isVk
          ? await mirrorImageToTelegramForVk(list[idx], tag, { botSlot })
          : await mangaHubMirrorImageToTelegram(list[idx], tag, refererUrl, false, botSlot);
        if (tgUrl) stored[idx] = tgUrl;
      })();
      batch.push(task);
    }
    await Promise.all(batch);
    if (onProgress) {
      await onProgress(Math.min(list.length, start + concurrency)).catch(() => {});
    }
    if (start + concurrency < list.length) {
      await ymSleep(pauseMs);
    }
  }
  return stored.filter(Boolean);
}

app.post('/api/upload-page', async (req, res) => {
  try {
    const { imageBase64, fileName, asDocument, sendAsDocument } = req.body || {};
    if (!imageBase64) return res.status(400).json({ error: 'Missing imageBase64' });

    const parsed = parseBase64Payload(imageBase64);
    if (!parsed || !parsed.buffer || parsed.buffer.length === 0) {
      return res.status(400).json({ error: 'Invalid imageBase64 data' });
    }

    let safeName = path.basename(String(fileName || `media_${Date.now()}.png`)).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (parsed.mimeType === 'image/png' && !/\.png$/i.test(safeName)) safeName = `${safeName}.png`;
    else if (parsed.mimeType === 'image/webp' && !/\.webp$/i.test(safeName)) safeName = `${safeName}.webp`;

    const shouldSendAsDocument =
      Boolean(asDocument || sendAsDocument) ||
      /^(gift|avatar_frame|card_frame|frame)_/i.test(safeName);

    let uploaded = null;
    if (TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID) {
      try {
        uploaded = await uploadBufferToTelegram(parsed.buffer, safeName, parsed.mimeType, {
          asDocument: shouldSendAsDocument,
          botSlot: TG_ACTIVE_BOTS.length >= 2 ? TG_ACTIVE_BOTS.length - 1 : 0,
        });
      } catch (tgErr) {
        console.warn('POST /api/upload-page Telegram fallback:', tgErr.message || tgErr);
      }
    }

    if (uploaded && uploaded.fileId) {
      return res.json({
        success: true,
        file_id: uploaded.fileId,
        fileId: uploaded.fileId,
        botIndex: uploaded.botIndex,
        fileName: safeName,
        url: buildTelegramProxyUrl(uploaded.fileId, uploaded.botIndex),
      });
    }

    const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safeName}`;
    await fs.promises.writeFile(path.join(tgMediaDir, diskName), parsed.buffer);
    return res.json({ success: true, fileName: diskName, url: `/uploads/tg-media/${diskName}` });
  } catch (err) {
    console.error('POST /api/upload-page:', err);
    return res.status(500).json({ error: err.message || 'Ошибка загрузки файла' });
  }
});

app.post('/api/upload-animation', async (req, res) => {
  try {
    const body = req.body || {};
    const rawData = body.animationBase64 || body.imageBase64 || body.videoBase64 || body.fileBase64 || '';
    const fileName = body.fileName || body.name || `anim_${Date.now()}.mp4`;
    if (!rawData) return res.status(400).json({ error: 'Missing animationBase64 / imageBase64' });

    const parsed = parseBase64Payload(rawData);
    if (!parsed || !parsed.buffer || parsed.buffer.length === 0) {
      return res.status(400).json({ error: 'Invalid animation data' });
    }

    const safeName = path.basename(String(fileName)).replace(/[^a-zA-Z0-9._-]/g, '_');
    let uploaded = null;
    if (TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID) {
      try {
        uploaded = await uploadBufferToTelegram(parsed.buffer, safeName, parsed.mimeType, {
          botSlot: TG_ACTIVE_BOTS.length >= 2 ? TG_ACTIVE_BOTS.length - 1 : 0,
        });
      } catch (tgErr) {
        console.warn('POST /api/upload-animation Telegram fallback:', tgErr.message || tgErr);
      }
    }

    if (uploaded && uploaded.fileId) {
      return res.json({
        success: true,
        file_id: uploaded.fileId,
        fileId: uploaded.fileId,
        botIndex: uploaded.botIndex,
        fileName: safeName,
        url: buildTelegramProxyUrl(uploaded.fileId, uploaded.botIndex),
      });
    }

    const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safeName}`;
    await fs.promises.writeFile(path.join(tgMediaDir, diskName), parsed.buffer);
    return res.json({ success: true, fileName: diskName, url: `/uploads/tg-media/${diskName}` });
  } catch (err) {
    console.error('POST /api/upload-animation:', err);
    return res.status(500).json({ error: err.message || 'Ошибка загрузки анимации' });
  }
});

// --- Жёсткая проверка русского перевода для манги и глав ---
function mcityHasRussianLetters(str) {
  return /[а-яА-ЯёЁ]/.test(String(str || ''));
}

function mcityHasUkrainianOnlyLetters(str) {
  const s = String(str || '');
  return /[іїєґІЇЄҐ]/.test(s) && !/[ыэъёЫЭЪЁ]/.test(s);
}

function mcityHasNonRussianLangTag(str) {
  return /(?:\(|\[)\s*(?:EN|ENG|ENGLISH|UK|UA|JP|JA|KO|KR|ZH|CN|ES|FR|DE|PT|IT|PL|ID|VI|TH|TR|AR|RAW)\s*(?:\)|\])/i.test(String(str || ''));
}

function mcityIsRussianChapter(chap) {
  if (!chap) return false;
  const rawLang = String(chap.lang || chap.translatedLanguage || chap.language || '').trim().toLowerCase();
  if (rawLang && rawLang !== 'ru' && !rawLang.startsWith('ru-')) return false;
  const title = String(chap.title || chap.chapter || '').trim();
  if (!title) return true;
  if (mcityHasNonRussianLangTag(title)) return false;
  if (mcityHasUkrainianOnlyLetters(title)) return false;
  return true;
}

function mcityIsRussianManga(manga, ruChaptersCount = 0) {
  if (!manga) return false;
  const rawLang = String(manga.lang || manga.language || '').trim().toLowerCase();
  if (rawLang && rawLang !== 'ru' && !rawLang.startsWith('ru-')) return false;
  const title = String(manga.title || '').trim();
  if (!title) return false;
  if (mcityHasNonRussianLangTag(title)) return false;
  if (mcityHasUkrainianOnlyLetters(title)) return false;
  // Русскоязычные источники (yamiko.me, mangashi.org, mangahub.ru) часто имеют латинские названия
  // (например Solo Leveling, One Piece, Nano Machine), поэтому не отклоняем их из-за латиницы в заголовке.
  return true;
}

async function ensureVkMangaAndChaptersSchema() {
  try {
    await pool.query(` CREATE TABLE IF NOT EXISTS public.mangas ( id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT DEFAULT '', cover TEXT DEFAULT '', description TEXT DEFAULT '', status TEXT DEFAULT 'Онгоинг', media_type TEXT DEFAULT 'Манхва', release_year TEXT DEFAULT '', genres TEXT[] DEFAULT '{}'::text[], is_hidden BOOLEAN DEFAULT FALSE, tags TEXT[] DEFAULT '{}'::text[], chapters_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW() ) `);
    await pool.query(`ALTER TABLE public.mangas ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Онгоинг'`).catch(() => {});
    await pool.query(`ALTER TABLE public.mangas ADD COLUMN IF NOT EXISTS media_type TEXT DEFAULT 'Манхва'`).catch(() => {});
    await pool.query(`ALTER TABLE public.mangas ADD COLUMN IF NOT EXISTS release_year TEXT DEFAULT ''`).catch(() => {});
    await pool.query(`ALTER TABLE public.mangas ADD COLUMN IF NOT EXISTS genres TEXT[] DEFAULT '{}'::text[]`).catch(() => {});
    await pool.query(`ALTER TABLE public.mangas ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}'::text[]`).catch(() => {});
    const mangaTagsType = await pool.query(`SELECT udt_name FROM information_schema.columns WHERE table_schema='public' AND table_name='mangas' AND column_name='tags'`);
    if (mangaTagsType.rows[0]?.udt_name === '_jsonb') {
      await pool.query(`ALTER TABLE public.mangas ALTER COLUMN tags TYPE TEXT[] USING ARRAY(SELECT jsonb_array_elements_text(COALESCE(tags,'[]'::jsonb)))`);
    }
    await pool.query(` CREATE TABLE IF NOT EXISTS public.chapters ( id BIGSERIAL PRIMARY KEY, manga_id TEXT NOT NULL, chapter_number INTEGER NOT NULL, title TEXT NOT NULL, pages JSONB DEFAULT '[]'::jsonb, source_library TEXT DEFAULT 'VK Article', created_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE (manga_id, chapter_number) ) `);
    await pool.query(`ALTER TABLE public.chapters ADD COLUMN IF NOT EXISTS source_library TEXT DEFAULT 'VK Article'`).catch(() => {});
  } catch (err) {
    console.warn('[VK Import] Проверка схемы mangas/chapters:', err.message || err);
  }
}

// ============================================================================
// ИМПОРТ МАНГИ И ГЛАВ ИЗ СТАТЕЙ ВК В TELEGRAM И БД (Mcity)
// ============================================================================
const VK_API_VERSION = '5.199';
const VK_DEFAULT_SERVICE_TOKEN = String(
  process.env.VK_SERVICE_TOKEN || process.env.VK_ACCESS_TOKEN || process.env.VK_TOKEN || ''
).trim();

let isVkImportRunning = false;
let vkImportLastRunAt = null;
let vkImportLastSummary = null;

const vkSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function vkNormalizeTitleKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\[.*?\]|\(.*?\)/g, '')
    .replace(/[^a-zа-яё0-9]+/gi, ' ')
    .trim();
}

function vkPickBestPhotoUrl(photoObj) {
  const sizes = Array.isArray(photoObj?.sizes) ? photoObj.sizes : [];
  const order = ['w', 'z', 'y', 'x', 'r', 'q', 'p', 'o', 'm', 's'];
  for (const code of order) {
    const hit = sizes.find((s) => s && s.type === code && s.url);
    if (hit) return String(hit.url).replace(/&amp;/g, '&');
  }
  const orig = photoObj?.orig_photo?.url || sizes[sizes.length - 1]?.url || '';
  return String(orig || '').replace(/&amp;/g, '&');
}

function vkParseChapterMeta(rawTitle = '', postText = '') {
  const combined = `${String(rawTitle || '').trim()} ${String(postText || '').trim()}`.trim();
  const numMatch = combined.match(/(?:глав[аые]?|гл\.?|ch(?:apter)?)\s*[#№:.-]?\s*(\d+(?:[.,]\d+)?)/i);
  const chapterNumber = numMatch ? parseFloat(numMatch[1].replace(',', '.')) : null;

  let cleanTitle = String(rawTitle || '').trim();
  if (!cleanTitle) {
    cleanTitle = String(postText || '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#')) || '';
  }

  const pipeParts = cleanTitle.split('|').map((p) => p.trim()).filter(Boolean);
  let mangaTitle = pipeParts.length > 1 ? pipeParts[0] : '';

  if (!mangaTitle) {
    const tagMatch = String(postText || '').match(/#([^\s#@]+)/);
    if (tagMatch && tagMatch[1]) {
      mangaTitle = tagMatch[1].replace(/_/g, ' ').trim();
    }
  }

  if (!mangaTitle && cleanTitle) {
    mangaTitle = cleanTitle
      .replace(/(?:[-–—|•:]\s*)?(?:глав[аые]?|гл\.?|ch(?:apter)?)\s*[#№:.-]?\s*\d+(?:[.,]\d+)?.*$/i, '')
      .trim();
  }

  return {
    mangaTitle: mangaTitle || 'Без названия',
    chapterNumber,
    fullTitle: cleanTitle || (chapterNumber !== null ? `Глава ${chapterNumber}` : 'Глава'),
  };
}

function vkExtractArticleImages(html = '') {
  const urls = [];
  const seen = new Set();
  const unescapeUrl = (u) =>
    String(u || '')
      .trim()
      .replace(/&amp;/g, '&')
      .replace(/\\u002F/gi, '/')
      .replace(/\\\//g, '/');

  const addUrl = (raw) => {
    let url = unescapeUrl(raw);
    if (!url || url.startsWith('data:') || url.startsWith('blob:')) return;
    if (url.startsWith('//')) url = 'https:' + url;
    if (!/^https?:\/\//i.test(url)) return;

    const lower = url.toLowerCase();
    if (
      lower.includes('emoji') ||
      lower.includes('avatar') ||
      lower.includes('sticker') ||
      lower.includes('icon') ||
      lower.endsWith('.svg')
    ) {
      return;
    }

    const isLikelyMangaImage =
      lower.includes('userapi.com') ||
      lower.includes('vkuserphoto') ||
      lower.includes('sun') ||
      /\.(jpe?g|png|webp)(\?|$)/i.test(lower);

    if (isLikelyMangaImage && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };

  const imgRegex = /<img[^>]+(?:data-src|data-orig-src|src)=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = imgRegex.exec(html)) !== null) {
    addUrl(m[1]);
  }

  const bgRegex = /background-image\s*:\s*url\(["']?([^"')]+)["']?\)/gi;
  while ((m = bgRegex.exec(html)) !== null) {
    addUrl(m[1]);
  }

  return urls;
}

async function mirrorImageToTelegramForVk(imageUrl, safeFileName, options = {}) {
  if (!imageUrl) return '';
  const cleanUrl = String(imageUrl).trim();
  if (cleanUrl.startsWith('/api/proxy-image')) return cleanUrl;

  const res = await fetch(cleanUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Referer': 'https://vk.com/',
      'Accept': 'image/webp,image/png,image/jpeg,image/*,*/*',
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} при скачивании картинки`);
  }

  const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer || buffer.length === 0) {
    throw new Error('Пустой файл изображения');
  }

  const ext =
    mimeType === 'image/png' ? 'png' :
    mimeType === 'image/webp' ? 'webp' :
    mimeType === 'image/gif' ? 'gif' : 'jpg';
  const baseName = path.basename(String(safeFileName || `vk_${Date.now()}.${ext}`)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const finalName = /\.(jpe?g|png|webp|gif)$/i.test(baseName) ? baseName : `${baseName}.${ext}`;

  if (TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID) {
    const uploaded = await uploadBufferToTelegram(buffer, finalName, mimeType, { asDocument: false, botSlot: options?.botSlot ?? null });
    if (uploaded && uploaded.fileId) {
      return buildTelegramProxyUrl(uploaded.fileId, uploaded.botIndex);
    }
  }

  const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${finalName}`;
  await fs.promises.writeFile(path.join(tgMediaDir, diskName), buffer);
  return `/uploads/tg-media/${diskName}`;
}

async function syncMangaAndChapterToSupabaseGateway(mangaRecord, chapterRecord) {
  if (!SUPABASE_GATEWAY_URL || !SUPABASE_GATEWAY_KEY) return;
  const headers = {
    apikey: SUPABASE_GATEWAY_KEY,
    Authorization: `Bearer ${SUPABASE_GATEWAY_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'resolution=merge-duplicates',
  };

  if (mangaRecord && mangaRecord.id) {
    const mangaIdStr = String(mangaRecord.id);

    // Если это частичное обновление (например, только счётчик глав после скачивания главы) — делаем PATCH,
    // чтобы НИКОГДА не затирать обложку, описание, теги и жанры пустыми значениями!
    if (mangaRecord._partialUpdate) {
      const patchObj = {};
      if (mangaRecord.chapters_count !== undefined) patchObj.chapters_count = Number(mangaRecord.chapters_count || 0);
      if (mangaRecord.cover) patchObj.cover = String(mangaRecord.cover);
      if (mangaRecord.description) patchObj.description = String(mangaRecord.description);
      if (mangaRecord.status) patchObj.status = String(mangaRecord.status);
      if (Array.isArray(mangaRecord.tags) && mangaRecord.tags.length > 0) patchObj.tags = mangaRecord.tags;
      if (Array.isArray(mangaRecord.genres) && mangaRecord.genres.length > 0) patchObj.genres = mangaRecord.genres;

      if (Object.keys(patchObj).length > 0) {
        try {
          await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/mangas?id=eq.${encodeURIComponent(mangaIdStr)}`, {
            method: 'PATCH',
            headers: {
              apikey: SUPABASE_GATEWAY_KEY,
              Authorization: `Bearer ${SUPABASE_GATEWAY_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(patchObj),
          });
        } catch (err) {
          console.warn('[Supabase Patch Manga]:', err.message || err);
        }
      }
    } else {
      const fullRow = {
        id: mangaIdStr,
        title: String(mangaRecord.title || 'Без названия'),
        author: String(mangaRecord.author || ''),
        cover: String(mangaRecord.cover || ''),
        description: String(mangaRecord.description || ''),
        status: String(mangaRecord.status || 'Онгоинг'),
        media_type: String(mangaRecord.media_type || mangaRecord.mediaType || 'Манхва'),
        release_year: String(mangaRecord.release_year || mangaRecord.releaseYear || ''),
        genres: Array.isArray(mangaRecord.genres) ? mangaRecord.genres : [],
        is_hidden: false,
        tags: Array.isArray(mangaRecord.tags) ? mangaRecord.tags : [],
        chapters_count: Number(mangaRecord.chapters_count || 0),
      };
      try {
        const r1 = await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/mangas?on_conflict=id`, {
          method: 'POST',
          headers,
          body: JSON.stringify([fullRow]),
        });
        if (!r1.ok) {
          // Fallback 1: без новых колонок (media_type/release_year/genres), если их нет в схеме Supabase
          const midRow = {
            id: fullRow.id,
            title: fullRow.title,
            author: fullRow.author,
            cover: fullRow.cover,
            description: fullRow.description,
            status: fullRow.status,
            is_hidden: false,
            tags: fullRow.tags,
            chapters_count: fullRow.chapters_count,
          };
          const r2 = await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/mangas?on_conflict=id`, {
            method: 'POST',
            headers,
            body: JSON.stringify([midRow]),
          });
          if (!r2.ok) {
            // Fallback 2: минимальный набор колонок + tags
            const r3 = await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/mangas?on_conflict=id`, {
              method: 'POST',
              headers,
              body: JSON.stringify([{
                id: fullRow.id,
                title: fullRow.title,
                author: fullRow.author,
                cover: fullRow.cover,
                description: fullRow.description,
                tags: fullRow.tags,
              }]),
            });
            if (!r3.ok) {
              await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/mangas?on_conflict=id`, {
                method: 'POST',
                headers,
                body: JSON.stringify([{
                  id: fullRow.id,
                  title: fullRow.title,
                  author: fullRow.author,
                  cover: fullRow.cover,
                  description: fullRow.description,
                }]),
              });
            }
          }
        }
      } catch (err) {
        console.warn('[Supabase Sync Manga]:', err.message || err);
      }
    }
  }

  if (chapterRecord && chapterRecord.manga_id) {
    const chapRow = {
      manga_id: String(chapterRecord.manga_id),
      chapter_number: Number(chapterRecord.chapter_number),
      title: String(chapterRecord.title || `Глава ${chapterRecord.chapter_number}`),
      pages: Array.isArray(chapterRecord.pages) ? chapterRecord.pages : [],
      source_library: chapterRecord.source_library || 'MangaHub',
    };
    const jsonHeaders = {
      apikey: SUPABASE_GATEWAY_KEY,
      Authorization: `Bearer ${SUPABASE_GATEWAY_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    };
    try {
      const filterQs = `manga_id=eq.${encodeURIComponent(chapRow.manga_id)}&chapter_number=eq.${encodeURIComponent(String(chapRow.chapter_number))}`;
      const patchRes = await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/chapters?${filterQs}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ title: chapRow.title, pages: chapRow.pages }),
      });
      const patched = patchRes.ok ? await patchRes.json().catch(() => []) : [];
      if (!Array.isArray(patched) || patched.length === 0) {
        const insRes = await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/chapters`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify([chapRow]),
        });
        if (!insRes.ok) {
          await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/chapters`, {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify([{
              manga_id: chapRow.manga_id,
              chapter_number: chapRow.chapter_number,
              title: chapRow.title,
              pages: chapRow.pages,
            }]),
          });
        }
      }
    } catch (err) {
      console.warn('[Supabase Sync Chapter]:', err.message || err);
    }
  }
}

async function runVkArticlesImport({ ownerId = '', domain = '', serviceToken = '', count = 30, maxChapters = 10, communityName = '', } = {}) {
  if (isVkImportRunning) {
    return { skipped: true, reason: 'already_running' };
  }
  const token = String(serviceToken || VK_DEFAULT_SERVICE_TOKEN || '').trim();
  if (!token) {
    throw new Error('Не задан сервисный ключ VK API (передайте serviceToken или задайте VK_SERVICE_TOKEN на сервере)');
  }

  isVkImportRunning = true;
  vkImportLastRunAt = new Date().toISOString();

  const summary = {
    startedAt: vkImportLastRunAt,
    ownerId: ownerId || null,
    domain: domain || null,
    createdMangas: [],
    addedChapters: [],
    skippedExisting: 0,
    errors: [],
  };

  try {
    await ensureVkMangaAndChaptersSchema();

    const params = new URLSearchParams({
      v: VK_API_VERSION,
      access_token: token,
      count: String(Math.min(100, Math.max(1, Number(count) || 30))),
    });
    if (ownerId) {
      params.set('owner_id', String(ownerId).trim());
    } else if (domain) {
      params.set('domain', String(domain).trim().replace(/^@/, ''));
    } else {
      throw new Error('Укажите ownerId (например -123456) или domain сообщества ВК');
    }

    const wallRes = await fetch(`https://api.vk.com/method/wall.get?${params.toString()}`);
    const wallJson = await wallRes.json().catch(() => null);
    if (!wallJson || wallJson.error) {
      throw new Error(`VK wall.get error: ${wallJson?.error?.error_msg || wallJson?.error?.error_code || 'Unknown error'}`);
    }

    const posts = Array.isArray(wallJson?.response?.items) ? wallJson.response.items : [];
    const articleEntries = [];

    for (const post of posts) {
      const atts = Array.isArray(post?.attachments) ? post.attachments : [];
      const artAtt = atts.find((a) => a && a.type === 'article' && a.article);
      if (!artAtt) continue;

      const art = artAtt.article;
      const articleUrl = String(art.url || art.view_url || '').trim();
      if (!articleUrl) continue;

      const meta = vkParseChapterMeta(art.title || '', post.text || '');
      const coverRaw =
        art.photo ? vkPickBestPhotoUrl(art.photo) :
        (atts.find((a) => a && a.type === 'photo' && a.photo) ? vkPickBestPhotoUrl(atts.find((a) => a && a.type === 'photo' && a.photo).photo) : '');

      articleEntries.push({
        postId: post.id,
        ownerId: post.owner_id,
        articleId: art.id || post.id,
        articleUrl,
        mangaTitle: meta.mangaTitle,
        chapterNumber: meta.chapterNumber,
        chapterTitle: meta.fullTitle,
        coverRaw,
        date: post.date ? Number(post.date) * 1000 : Date.now(),
      });
    }

    articleEntries.sort((a, b) => {
      if (a.chapterNumber !== null && b.chapterNumber !== null && a.chapterNumber !== b.chapterNumber) {
        return a.chapterNumber - b.chapterNumber;
      }
      return a.date - b.date;
    });

    const { rows: existingMangas } = await pool.query('SELECT id, title, cover, author, description FROM public.mangas');
    const mangaByKey = new Map();
    for (const m of existingMangas) {
      const k = vkNormalizeTitleKey(m.title);
      if (k) mangaByKey.set(k, m);
    }

    let importedCount = 0;
    const limitChapters = Math.max(1, Math.min(100, Number(maxChapters) || 10));

    for (const entry of articleEntries) {
      if (importedCount >= limitChapters) break;

      try {
        const mangaKey = vkNormalizeTitleKey(entry.mangaTitle) || `vk_manga_${Math.abs(Number(entry.ownerId || 0))}`;
        let dbManga = mangaByKey.get(mangaKey);

        if (!dbManga) {
          let tgCoverUrl = '';
          if (entry.coverRaw) {
            try {
              tgCoverUrl = await mirrorImageToTelegramForVk(
                entry.coverRaw,
                `vk_cover_${mangaKey}_${Date.now()}.jpg`
              );
            } catch (covErr) {
              summary.errors.push(`Обложка «${entry.mangaTitle}»: ${covErr.message || covErr}`);
            }
          }

          const newMangaId = `vk_${Math.abs(Number(entry.ownerId || 0))}_${crypto.createHash('md5').update(mangaKey).digest('hex').slice(0, 8)}`;
          const authorLabel = String(communityName || domain || `VK ${entry.ownerId || ''}`).trim() || 'VK';
          const descText = `Манга автоматически добавлена из сообщества ВКонтакте (${authorLabel}).`;

          try {
            const insM = await pool.query(
              `INSERT INTO public.mangas (id, title, author, cover, description, is_hidden, tags) VALUES ($1, $2, $3, $4, $5, FALSE, $6::jsonb) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title RETURNING id, title, cover, author, description`,
              [newMangaId, entry.mangaTitle, authorLabel, tgCoverUrl, descText, JSON.stringify(['Манхва'])]
            );
            dbManga = insM.rows[0] || { id: newMangaId, title: entry.mangaTitle, cover: tgCoverUrl, author: authorLabel, description: descText };
          } catch (_) {
            const insM = await pool.query(
              `INSERT INTO public.mangas (id, title, author, cover, description) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title RETURNING id, title, cover, author, description`,
              [newMangaId, entry.mangaTitle, authorLabel, tgCoverUrl, descText]
            );
            dbManga = insM.rows[0] || { id: newMangaId, title: entry.mangaTitle, cover: tgCoverUrl, author: authorLabel, description: descText };
          }

          mangaByKey.set(mangaKey, dbManga);
          summary.createdMangas.push({ id: dbManga.id, title: dbManga.title, cover: tgCoverUrl });
          await syncMangaAndChapterToSupabaseGateway(dbManga, null);
        }

        const { rows: existingChaps } = await pool.query(
          'SELECT chapter_number, title FROM public.chapters WHERE manga_id = $1 ORDER BY chapter_number ASC',
          [String(dbManga.id)]
        );

        let maxSeq = 0;
        let alreadyExists = false;
        for (const chRow of existingChaps) {
          const seq = Number(chRow.chapter_number || 0);
          if (seq > maxSeq) maxSeq = seq;
          const existingTitle = String(chRow.title || '').trim().toLowerCase();
          if (existingTitle === entry.chapterTitle.toLowerCase()) {
            alreadyExists = true;
            break;
          }
          if (entry.chapterNumber !== null) {
            const mNum = existingTitle.match(/глав[аые]?\s*(\d+(?:[.,]\d+)?)/i);
            if (mNum && parseFloat(mNum[1].replace(',', '.')) === entry.chapterNumber) {
              alreadyExists = true;
              break;
            }
          }
        }

        if (alreadyExists) {
          summary.skippedExisting += 1;
          continue;
        }

        const artRes = await fetch(entry.articleUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': 'ru-RU,ru;q=0.9',
          },
        });
        if (!artRes.ok) {
          summary.errors.push(`Статья «${entry.chapterTitle}»: HTTP ${artRes.status}`);
          continue;
        }

        const html = await artRes.text();
        const rawPageUrls = vkExtractArticleImages(html);
        if (rawPageUrls.length === 0) {
          summary.errors.push(`Статья «${entry.chapterTitle}»: страницы не найдены в разметке статьи`);
          continue;
        }

        const tgPages = await mirrorPagesInParallel(
          rawPageUrls,
          (pIdx) => `${dbManga.id}_vk${entry.articleId}_p${pIdx + 1}`,
          'https://vk.com/',
          { isVk: true, pauseMs: 180 }
        );

        if (tgPages.length === 0) {
          summary.errors.push(`Статья «${entry.chapterTitle}»: не удалось сохранить страницы в Telegram`);
          continue;
        }

        const nextChapterNum = maxSeq + 1;
        await mangaHubSaveChapterToDbAndSupabase(String(dbManga.id), dbManga.title, nextChapterNum, entry.chapterTitle, tgPages, 'VK Article');

        await pool
          .query(
            'UPDATE public.mangas SET chapters_count = (SELECT COUNT(*)::int FROM public.chapters WHERE manga_id = $1) WHERE id = $1',
            [String(dbManga.id)]
          )
          .catch(() => {});

        const savedChap = {
          manga_id: String(dbManga.id),
          chapter_number: nextChapterNum,
          title: entry.chapterTitle,
          pages: tgPages,
        };
        await syncMangaAndChapterToSupabaseGateway(dbManga, savedChap);

        importedCount += 1;
        summary.addedChapters.push({
          mangaId: dbManga.id,
          mangaTitle: dbManga.title,
          chapterTitle: entry.chapterTitle,
          pagesCount: tgPages.length,
        });
        await vkSleep(800);
      } catch (itemErr) {
        summary.errors.push(`«${entry.chapterTitle}»: ${itemErr.message || itemErr}`);
      }
    }
  } catch (err) {
    summary.error = err.message || String(err);
    throw err;
  } finally {
    summary.finishedAt = new Date().toISOString();
    vkImportLastSummary = summary;
    isVkImportRunning = false;
  }

  return summary;
}

app.post('/api/admin/vk-import', async (req, res) => {
  try {
    const body = req.body || {};
    const report = await runVkArticlesImport({
      ownerId: body.ownerId || body.owner_id || '',
      domain: body.domain || body.groupDomain || body.group || '',
      serviceToken: body.serviceToken || body.accessToken || body.token || '',
      count: body.count || 30,
      maxChapters: body.maxChapters || 10,
      communityName: body.communityName || body.author || '',
    });
    return res.json({ success: true, report });
  } catch (err) {
    console.error('POST /api/admin/vk-import:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка импорта из ВК' });
  }
});

app.get('/api/admin/vk-import/status', (_req, res) => {
  return res.json({
    success: true,
    running: isVkImportRunning,
    lastRunAt: vkImportLastRunAt,
    lastSummary: vkImportLastSummary,
  });
});

// ============================================================================
// ЗЕРКАЛИРОВАНИЕ МАНГИ И ГЛАВ ИЗ YAMIKO.ME В БД И TELEGRAM (С АВТОПОИСКОМ)
// ============================================================================
let isYamikoImportRunning = false;
let yamikoImportLastRunAt = null;
let yamikoImportLastSummary = null;
let yamikoLiveBots = {};

// Управление циклом и пропусками Yamiko
let yamikoCycleToken = 0;                 // инкремент мгновенно останавливает старый цикл
let yamikoCurrentCycleUrls = [];          // тайтлы текущего цикла
let yamikoSkipOnceUrls = new Set();       // пропуск тайтлов прошлого цикла (действует ровно 1 цикл)
let yamikoSkipBots = new Set();           // боты, которым нажали «Пропустить мангу»
let yamikoSkippedInCycle = new Set();     // URL, пропущенные вручную в текущем цикле
let yamikoLastConfig = {
  urls: [String(process.env.YAMIKO_START_URL || 'https://yamiko.me/catalog').trim()],
  maxMangas: Math.max(1, Math.min(50, Number(process.env.YAMIKO_MAX_MANGAS || 9) || 9)),
  maxCatalogPages: Math.max(1, Math.min(10, Number(process.env.YAMIKO_MAX_CATALOG_PAGES || 2) || 2)),
  maxChapters: Math.max(1, Math.min(200, Number(process.env.YAMIKO_MAX_CHAPTERS || 40) || 40)),
};

function updateYamikoBotState(botNum, patch) {
  const key = `bot_${botNum}`;
  yamikoLiveBots[key] = {
    ...(yamikoLiveBots[key] || { botIndex: botNum, savedChapters: 0, errorsCount: 0 }),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
}

const ymSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ymJitter = (baseMs) => ymSleep(baseMs + Math.floor(Math.random() * 450));

function ymToAbsUrl(baseUrl, raw) {
  if (!raw) return '';
  const cleaned = String(raw).trim().replace(/&amp;/g, '&');
  if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('blob:')) return '';
  try {
    return new URL(cleaned, baseUrl).href;
  } catch {
    return '';
  }
}

function ymStripQuery(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl || '').split('?')[0];
  }
}

function ymNormalizeMangaTitleKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ymNormalizeChapterTitleKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\b(?:глава|главы|гл\.?|chapter|ch\.?|том|vol\.?)\b/gi, ' ')
    .replace(/[^a-zа-я0-9.]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ymParseChapterNumber(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  // Сначала всегда ищем явное "Глава N" / "Chapter N"
  const m = raw.match(/(?:глав[аые]?|гл\.?|glava|ch(?:apter)?|episode|эпизод)\s*[#№:._/-]?\s*(\d+(?:[.,]\d+)?)/i);
  if (m) {
    const val = parseFloat(m[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  const rev = raw.match(/(?:^|[\s,–—|•:-])(\d+(?:[.,]\d+)?)\s*(?:глав[аые]?|гл\.?|ch(?:apter)?)(?:$|[\s,–—|•:-])/i);
  if (rev) {
    const val = parseFloat(rev[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  // Для fallback убираем упоминания тома ("Том 2", "Vol. 2", "v2"), чтобы том не путался с номером главы
  const withoutVol = raw.replace(/\b(?:том|т\.?|vol(?:ume)?\.?|v)\s*[-#№:._]?\s*\d+(?:[.,]\d+)?/gi, ' ').trim();
  if (!withoutVol) return null;
  const fallback = withoutVol.match(/(?:^|[\s#№/:-])(\d+(?:[.,]\d+)?)(?:$|[\s,–—|•:/-])/);
  if (fallback) {
    const val = parseFloat(fallback[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

// Строгий парсер номера главы: ищет ТОЛЬКО явное упоминание "Глава N" / "Chapter N" / "Гл. N"
// (не цепляет годы 2024, "18+", числа из названия манги и номера томов)
function ymParseExplicitChapterNumber(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const m = raw.match(/(?:глав[аые]?|гл\.?|glava|ch(?:apter)?|episode|эпизод)\s*[#№:._/-]?\s*(\d+(?:[.,]\d+)?)/i);
  if (m) {
    const val = parseFloat(m[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  const rev = raw.match(/(?:^|[\s,–—|•:-])(\d+(?:[.,]\d+)?)\s*(?:глав[аые]?|гл\.?|ch(?:apter)?)(?:$|[\s,–—|•:-])/i);
  if (rev) {
    const val = parseFloat(rev[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

// Извлекаем реальные URL и объекты глав из встроенного JSON (Next.js App Router / Nuxt / SPA)
function ymExtractChaptersFromEmbeddedJson(html, pageUrl) {
  const found = [];
  const seen = new Set();
  if (!html || typeof html !== 'string') return found;

  const normalized = html
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/\\\\\//g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u002F/gi, '/');

  let mangaPathPrefix = '';
  let pageOrigin = '';
  try {
    const u = new URL(pageUrl);
    pageOrigin = u.origin;
    const pm = u.pathname.match(/^(\/(?:manga|title|comics|manhwa)\/[^/]+)/i);
    if (pm) mangaPathPrefix = `${u.origin}${pm[1]}`;
  } catch (_) {}

  const addEntry = (num, url, label = '') => {
    const parsedN = num != null ? Number(num) : null;
    if (parsedN == null || !Number.isFinite(parsedN) || parsedN < 1) return;
    const abs = url ? ymToAbsUrl(pageUrl, url) : '';
    if (!abs) return;
    if (pageOrigin && !abs.startsWith(pageOrigin)) return;
    const key = `n:${parsedN}:${abs}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      chapterNumber: parsedN,
      num: parsedN,
      chapter: label || `Глава ${parsedN}`,
      title: label || `Глава ${parsedN}`,
      chapterUrl: abs,
      url: abs,
    });
  };

  const isYamikoUrl = /yamiko\.me/i.test(pageUrl);

  // 1. Прямые URL глав вида /manga/<slug>/chapter/<anything> или /read/<slug>/<anything>
  const urlRe = /(?:https?:\/\/[^"'\s<>\\]+)?\/(?:(?:manga|title|comics|manhwa)\/[^"'\s<>\\/]+\/(?:(?:chapter|chapters|read)\/[^"'\s<>\\?&#]+|glava[-_][^"'\s<>\\?&#]+)|read\/[^"'\s<>\\/]+\/[^"'\s<>\\?&#]+)/gi;
  let um;
  while ((um = urlRe.exec(normalized)) !== null) {
    const rawHref = um[0];
    const abs = ymToAbsUrl(pageUrl, rawHref);
    if (!abs) continue;
    if (mangaPathPrefix && /\/(?:manga|title|comics|manhwa)\//i.test(abs) && !abs.toLowerCase().startsWith(mangaPathPrefix.toLowerCase() + '/')) {
      continue;
    }
    if (pageOrigin && !abs.startsWith(pageOrigin)) continue;
    // На yamiko.me в URL /chapter/2969434 стоит внутренний ID, а не номер главы — берём номер из соседнего JSON-контекста
    const explicit = isYamikoUrl ? null : ymParseExplicitChapterNumber(abs);
    if (explicit != null && explicit <= 5000) {
      addEntry(explicit, abs);
    } else {
      const ctxSlice = normalized.slice(Math.max(0, um.index - 220), Math.min(normalized.length, um.index + rawHref.length + 220));
      const ctxNumM = ctxSlice.match(/"(?:chapter_number|chapterNumber|number|num|chapter)"\s*:\s*"?(\d+(?:\.\d+)?)"?/i);
      const fallbackNum = ctxNumM ? Number(ctxNumM[1]) : null;
      if (fallbackNum != null && Number.isFinite(fallbackNum) && fallbackNum >= 1 && fallbackNum <= 5000) {
        addEntry(fallbackNum, abs);
      }
    }
  }

  // 2. Объекты внутри "chapters":[...] или "nextChapter":{...} / "firstChapter":{...}
  const parseChapterObject = (chunk) => {
    const numM = chunk.match(/"(?:chapter_number|chapterNumber|number|num|chapter)"\s*:\s*"?(\d+(?:\.\d+)?)"?/i);
    if (!numM) return;
    const num = Number(numM[1]);
    if (!Number.isFinite(num) || num < 1 || num > 5000) return;
    const urlM = chunk.match(/"(?:url|href|path|link)"\s*:\s*"([^"]+)"/i);
    const slugM = chunk.match(/"(?:slug|uuid|chapter_slug|chapterSlug|id|chapter_id|chapterId)"\s*:\s*"?([a-zA-Z0-9_-]{1,80})"?/i);
    const titleM = chunk.match(/"(?:title|name)"\s*:\s*"([^"]{1,100})"/i);
    let candUrl = '';
    if (urlM && /(?:\/chapter|\/chapters|\/read|\/ch\/|\/glava[-_])/i.test(urlM[1])) {
      candUrl = urlM[1];
    } else if (slugM && mangaPathPrefix) {
      // На mangashi.org / manga-shi.org и для слагов вида glava-10 путь идёт без /chapter/
      const isMangaShi = /manga-?shi\.org/i.test(pageUrl);
      const slugVal = String(slugM[1] || '').replace(/^\/+/, '');
      if (isMangaShi || /^glava[-_]/i.test(slugVal)) {
        candUrl = `${mangaPathPrefix}/${slugVal}`;
      } else {
        candUrl = `${mangaPathPrefix}/chapter/${slugVal}`;
      }
    }
    if (candUrl) {
      addEntry(num, candUrl, titleM ? ymDecodeJsonString(titleM[1]) : `Глава ${num}`);
    }
  };

  // Ищем блоки "nextChapter":{...}, "next_chapter":{...}, "firstChapter":{...}, "first_chapter":{...}
  const singleChRe = /"(?:nextChapter|next_chapter|firstChapter|first_chapter|prevChapter|prev_chapter)"\s*:\s*(\{[^{}]{5,450}\})/gi;
  let sm;
  while ((sm = singleChRe.exec(normalized)) !== null) {
    parseChapterObject(sm[1]);
  }

  // Ищем массивы "chapters":[ ... ] (до 300КБ, включая объекты с вложенными полями)
  const chapArrRe = /"(?:chapters|chapterList|chapter_list|branches)"\s*:\s*\[/gi;
  let am;
  while ((am = chapArrRe.exec(normalized)) !== null) {
    const startIdx = am.index + am[0].length;
    const slice = normalized.slice(startIdx, Math.min(normalized.length, startIdx + 300000));
    // Проходим по верхнеуровневым объектам массива с учётом вложенных фигурных скобок
    let depth = 0;
    let objStart = -1;
    let count = 0;
    for (let i = 0; i < slice.length && count < 2000; i++) {
      const ch = slice[i];
      if (ch === '{') {
        if (depth === 0) objStart = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && objStart !== -1) {
          const chunk = slice.slice(objStart, i + 1);
          if (chunk.length >= 8 && chunk.length <= 2500) {
            parseChapterObject(chunk);
          }
          objStart = -1;
          count++;
        }
      } else if (ch === ']' && depth === 0) {
        break;
      }
    }
  }

  return found;
}

function ymIsServiceChapterLinkText(label) {
  const s = String(label || '').trim().toLowerCase();
  return !s || /читать с (первой|1-?й) главы|продолжить чтение|начать чтение/i.test(s);
}

function ymBuildPagesSignature(pages) {
  const arr = Array.isArray(pages) ? pages.filter(Boolean) : [];
  if (!arr.length) return '';
  const first = ymStripQuery(arr[0]);
  const last = ymStripQuery(arr[arr.length - 1]);
  return `${arr.length}:${first}:${last}`;
}

function ymIsSingleMangaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const p = u.pathname.replace(/\/+$/, '');
    return /\/manga\/[^/]+$/i.test(p) && !p.includes('/chapter/');
  } catch {
    return false;
  }
}

function ymIsChapterPageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const p = u.pathname.replace(/\/+$/, '');
    return /\/manga\/[^/]+\/chapter\/[^/]+$/i.test(p) || /\/chapter\/[^/]+/i.test(p);
  } catch {
    return false;
  }
}

function ymDeriveMangaUrlFromChapterUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/^(\/manga\/[^/]+)\/chapter\//i);
    if (m && m[1]) {
      return `${u.origin}${m[1]}`;
    }
  } catch {}
  return '';
}

function ymCanonicalMangaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    u.search = '';
    u.pathname = u.pathname.replace(/\/+$/, '');
    return u.href;
  } catch {
    return rawUrl;
  }
}

// --- Общий ограничитель частоты HTML-запросов по домену + авто-пауза при HTTP 429 ---
const hostRateState = new Map();

function getHostMinIntervalMs(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h.includes('yamiko')) return Math.max(900, Number(process.env.YAMIKO_HTML_DELAY_MS) || 1400);
  if (h.includes('mangashi') || h.includes('manga-shi') || h.includes('mangahub') || h.includes('mangabuff')) return 550;
  return 350;
}

async function acquireHostHtmlSlot(rawUrl) {
  let host = 'default';
  try { host = new URL(rawUrl).hostname.toLowerCase(); } catch (_) {}
  const minInterval = getHostMinIntervalMs(host);
  let state = hostRateState.get(host);
  if (!state) {
    state = { chain: Promise.resolve(), nextAllowedAt: 0 };
    hostRateState.set(host, state);
  }
  const waitPromise = state.chain.then(async () => {
    const now = Date.now();
    const waitMs = Math.max(0, state.nextAllowedAt - now);
    if (waitMs > 0) await ymSleep(waitMs);
    state.nextAllowedAt = Date.now() + minInterval;
  });
  state.chain = waitPromise.catch(() => {});
  await waitPromise;
  return host;
}

function noteHostRateLimit429(host, retryAfterHeader, attempt) {
  const state = hostRateState.get(host);
  let delayMs = [5000, 10000, 18000][Math.min(attempt, 2)] || 10000;
  if (retryAfterHeader) {
    const sec = Number(retryAfterHeader);
    if (Number.isFinite(sec) && sec > 0) {
      delayMs = Math.max(3000, Math.min(30000, Math.ceil(sec * 1000)));
    }
  }
  if (state) {
    state.nextAllowedAt = Math.max(state.nextAllowedAt, Date.now() + delayMs);
  }
  return delayMs;
}

async function ymFetchHtml(url, referer = 'https://yamiko.me/') {
  let lastStatus = 0;
  let lastErrMsg = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const host = await acquireHostHtmlSlot(url);
    try {
      const res = await fetchWithTimeout(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
          'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
          'Referer': referer,
        },
      }, REQUEST_TIMEOUT_MS);
      if (res.status === 429 || res.status === 503) {
        lastStatus = res.status;
        const waitMs = noteHostRateLimit429(host, res.headers.get('retry-after'), attempt);
        console.warn(`[RateLimit ${res.status}] ${host}: пауза ${Math.round(waitMs / 1000)}с (попытка ${attempt + 1}/3)`);
        if (attempt < 3) {
          await ymSleep(waitMs);
          continue;
        }
      }
      if (res.status === 403 || res.status === 520 || res.status === 521 || res.status === 522 || res.status === 525) {
        lastStatus = res.status;
        break;
      }
      if (res.status === 404 || res.status === 410) {
        const notFoundErr = new Error(`HTTP ${res.status} при запросе ${url}`);
        notFoundErr.noProxyFallback = true;
        throw notFoundErr;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} при запросе ${url}`);
      }
      const html = await res.text();
      if (isCloudflareOrAntiBotHtml(html)) {
        lastStatus = 403;
        lastErrMsg = 'Обнаружена защита Cloudflare/антибот';
        break;
      }
      return html;
    } catch (err) {
      if (err && err.noProxyFallback) throw err;
      lastErrMsg = err.message || String(err);
      if (attempt < 2) {
        await ymSleep(1200);
        continue;
      }
    }
  }
  if (BROWSER_PROXY_URL) {
    console.warn(`[BrowserProxy Fallback][Auto] ymFetchHtml -> ${url} (${lastErrMsg || 'HTTP ' + lastStatus})`);
    const proxied = await fetchHtmlViaBrowserProxy(url, { scroll: false, priority: 1 });
    if (proxied && proxied.html) return proxied.html;
  }
  throw new Error(lastErrMsg || `HTTP ${lastStatus || 429} при запросе ${url}`);
}

async function ymDiscoverMangaUrls(startUrl, maxCatalogPages = 1, maxMangas = 20, excludeUrls = new Set()) {
  const discovered = [];
  const seenMangaUrls = new Set();
  const visitedCatalogPages = new Set();
  const queue = [startUrl];
  const effectiveMaxPages = excludeUrls.size > 0 ? Math.max(maxCatalogPages + 3, 5) : maxCatalogPages;

  while (queue.length > 0 && visitedCatalogPages.size < effectiveMaxPages && seenMangaUrls.size < maxMangas) {
    const currentUrl = queue.shift();
    if (!currentUrl || visitedCatalogPages.has(currentUrl)) continue;
    visitedCatalogPages.add(currentUrl);

    if (ymIsSingleMangaUrl(currentUrl)) {
      const canon = ymCanonicalMangaUrl(currentUrl);
      if (!seenMangaUrls.has(canon) && !excludeUrls.has(canon)) {
        seenMangaUrls.add(canon);
        discovered.push(canon);
      }
      continue;
    }

    const html = await ymFetchHtml(currentUrl, 'https://yamiko.me/');
    const $ = cheerio.load(html);

    $('a[href*="/manga/"]').each((_, el) => {
      if (seenMangaUrls.size >= maxMangas) return;
      const href = $(el).attr('href');
      const abs = ymToAbsUrl(currentUrl, href);
      if (!abs || !ymIsSingleMangaUrl(abs)) return;
      const canon = ymCanonicalMangaUrl(abs);
      if (!seenMangaUrls.has(canon) && !excludeUrls.has(canon)) {
        seenMangaUrls.add(canon);
        discovered.push(canon);
      }
    });

    if (visitedCatalogPages.size < effectiveMaxPages) {
      $('a[href]').each((_, el) => {
        const href = String($(el).attr('href') || '').trim();
        if (!href) return;
        const abs = ymToAbsUrl(currentUrl, href);
        if (!abs || visitedCatalogPages.has(abs)) return;
        try {
          const parsed = new URL(abs);
          if (parsed.hostname.includes('yamiko.me') && (parsed.searchParams.has('page') || /\/page\/\d+/i.test(parsed.pathname))) {
            if (!queue.includes(abs)) queue.push(abs);
          }
        } catch {}
      });

      if (queue.length === 0 && seenMangaUrls.size < maxMangas) {
        try {
          const curParsed = new URL(currentUrl);
          const curPage = Math.max(1, Number(curParsed.searchParams.get('page') || 1));
          curParsed.searchParams.set('page', String(curPage + 1));
          const nextPageUrl = curParsed.href;
          if (!visitedCatalogPages.has(nextPageUrl)) queue.push(nextPageUrl);
        } catch {}
      }
    }

    if (queue.length > 0 && visitedCatalogPages.size < effectiveMaxPages && seenMangaUrls.size < maxMangas) {
      await ymJitter(1500);
    }
  }

  return discovered.slice(0, maxMangas);
}

/** * Зеркалирование изображения: * - Страницы глав отправляются в Telegram как файл (sendDocument) для сохранения исходного качества. * - Превью/обложка манги зеркалируется отдельно в cover тайтла. */
async function ymMirrorImage(imageUrl, fileTag, referer = 'https://yamiko.me/', options = {}) {
  if (!imageUrl) return '';
  if (imageUrl.startsWith('/api/proxy-image') || imageUrl.startsWith('/uploads/')) {
    return imageUrl;
  }

  const sendAsFile = Boolean(options && options.asDocument);

  const res = await fetchWithTimeout(imageUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Referer': referer,
      'Accept': 'image/webp,image/png,image/jpeg,image/*,*/*',
    },
  }, REQUEST_TIMEOUT_MS);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} при скачивании картинки`);
  }

  const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) {
    throw new Error('Пустой файл изображения');
  }

  const forceJpgFile = Boolean(options && options.forceJpgFile);
  const ext = forceJpgFile
    ? 'jpg'
    : (mimeType === 'image/png' ? 'png' :
       mimeType === 'image/webp' ? 'webp' :
       mimeType === 'image/gif' ? 'gif' : 'jpg');
  const docMime = forceJpgFile ? 'image/jpeg' : mimeType;
  const safeName = `${String(fileTag || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_')}.${ext}`;

  if (TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID) {
    try {
      const uploaded = await uploadBufferToTelegram(buffer, safeName, docMime, { asDocument: sendAsFile, botSlot: options?.botSlot ?? null });
      if (uploaded && uploaded.fileId) {
        return buildTelegramProxyUrl(uploaded.fileId, uploaded.botIndex);
      }
    } catch (tgErr) {
      if (!sendAsFile) {
        const msg = String(tgErr && tgErr.message || tgErr || '');
        if (/PHOTO_INVALID_DIMENSIONS|WEBP_MIME_TYPE|IMAGE_PROCESS_FAILED|dimension/i.test(msg)) {
          const docUp = await uploadBufferToTelegram(buffer, safeName, mimeType, { asDocument: true, botSlot: options?.botSlot ?? null });
          if (docUp && docUp.fileId) {
            return buildTelegramProxyUrl(docUp.fileId, docUp.botIndex);
          }
        }
      }
      throw tgErr;
    }
  }

  const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safeName}`;
  await fs.promises.writeFile(path.join(tgMediaDir, diskName), buffer);
  return `/uploads/tg-media/${diskName}`;
}

function mangaHubIsBadChapterTitle(raw) {
  const s = String(raw || '').trim();
  if (!s) return true;
  if (/следующ[а-яё\s]*глав|предыдущ[а-яё\s]*глав|последняя\s*:|начать\s+чтение|читать\s+с\s+(?:первой|1-?й)|далее|впер[её]д|назад|next\s*chapter|prev(?:ious)?\s*chapter/i.test(s)) {
    return true;
  }
  if (/[→←»«]/.test(s)) return true;
  return false;
}

function mangaHubCleanChapterTitle(rawTitle, chapterNum) {
  const numStr = (chapterNum != null && Number.isFinite(Number(chapterNum))) ? String(Number(chapterNum)) : '';
  const fallback = numStr ? `Глава ${numStr}` : 'Глава';
  let s = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!s || mangaHubIsBadChapterTitle(s)) return fallback;

  // Убираем префиксы "Последняя:", "Новая:", стрелки и мусор навигации
  s = s
    .replace(/^(?:последняя|новая|свежая|актуальная)\s*[:\-–—]\s*/i, '')
    .replace(/[→←»«]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s || mangaHubIsBadChapterTitle(s)) return fallback;

  // Если название длинное или содержит название сайта — сводим к чистому "Глава N"
  if (s.length > 90 || /(?:yamiko|mangahub|mangashi|читать онлайн|бесплатно)/i.test(s)) {
    return fallback;
  }
  if (numStr && !new RegExp(`(?:глав[аые]?|гл\.?)\s*${numStr.replace('.', '\\.')}\b`, 'i').test(s)) {
    // Если там только число или том без слова Глава — делаем аккуратное "Глава N"
    if (/^(?:том\s*\d+\s*)?[\d.,\s-]+$/i.test(s)) return fallback;
    return fallback;
  }
  return s;
}

function ymIsPromoOrOgBannerUrl(url) {
  if (!url) return true;
  const lower = String(url).toLowerCase();
  if (lower.endsWith('.svg') || lower.endsWith('.ico')) return true;
  return (
    /(?:\/og\/|\/og\?|og-image|og_image|opengraph|open-graph|share-card|social-card|chapter-card|chapter-og|yamiko-share|mc\.yandex|vk\.com\/rtrg)/i.test(lower) ||
    /(?:^|[\/_.-])(?:share|promo|banner|watermark|placeholder|avatar|avatars|logo|logos|icon|icons|favicon|emoji|sticker|stickers|sprite|ads|advert|adserver)(?:[\/_.-]|$)/i.test(lower)
  );
}

function ymIsNonPageAssetUrl(url) {
  if (!url) return true;
  if (ymIsPromoOrOgBannerUrl(url)) return true;
  const lower = String(url).toLowerCase();
  // Проверяем именно отдельные сегменты пути/имени файла, чтобы НЕ резать /uploads/ или /downloads/!
  return /(?:^|[\/_-])(?:cover|covers|poster|posters|thumb|thumbs|thumbnail|thumbnails|preview|previews)(?:[\/_.-]|$)/i.test(lower);
}

function ymIsValidCoverCandidate(url, pageUrl) {
  if (!url) return false;
  if (ymIsPromoOrOgBannerUrl(url)) return false;
  try {
    const u = new URL(url, pageUrl);
    return /^https?:$/i.test(u.protocol);
  } catch {
    return false;
  }
}

function ymDecodeJsonString(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, ' ')
    .replace(/\\\//g, '/')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\"/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function ymExtractEmbeddedJsonMeta(html, pageUrl) {
  const result = { cover: '', description: '', genres: [], tags: [], author: '', year: '', status: '', mediaType: '', totalChapters: 0 };
  if (!html || typeof html !== 'string') return result;

  // Разворачиваем двойное экранирование Next.js App Router (self.__next_f.push([1, "..."]))
  const normalized = html
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/\\\\\//g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u002F/gi, '/');

  // 1. Вертикальная обложка из JSON-гидратации
  const coverRe = /"(?:cover|cover_url|coverUrl|poster|poster_url|posterUrl|vertical_cover|image_url|imageUrl)"\s*:\s*"((?:https?:\/\/|\/)[^"\\]+\.(?:jpe?g|png|webp)(?:\?[^"\\]*)?)"/gi;
  let cm;
  while ((cm = coverRe.exec(normalized)) !== null) {
    const abs = ymToAbsUrl(pageUrl, cm[1]);
    if (abs && ymIsValidCoverCandidate(abs, pageUrl)) {
      result.cover = abs;
      break;
    }
  }

  // 2. Описание тайтла из JSON-гидратации
  const descRe = /"(?:description|synopsis|summary|about|rus_description|description_ru)"\s*:\s*"([^"]{20,3000})"/gi;
  let dm;
  while ((dm = descRe.exec(normalized)) !== null) {
    const decoded = ymDecodeJsonString(dm[1]);
    if (decoded.length >= 20 && /[а-яА-ЯёЁ]/.test(decoded) && !/читать.*онлайн.*бесплатно/i.test(decoded)) {
      result.description = decoded;
      break;
    }
  }

  // 3. Жанры и теги из JSON-гидратации
  const extractNamedArray = (fieldRegex, targetArr, maxLen) => {
    const m = normalized.match(fieldRegex);
    if (!m) return;
    const block = m[1];
    const nameRe = /"(?:name|title|label|ru|name_ru|rus_name)"\s*:\s*"([^"\\]{2,45})"/gi;
    let nm;
    while ((nm = nameRe.exec(block)) !== null && targetArr.length < maxLen) {
      const val = ymDecodeJsonString(nm[1]).replace(/^#/, '').trim();
      if (val && !targetArr.includes(val)) targetArr.push(val);
    }
    if (targetArr.length === 0) {
      const strRe = /"([^"\\]{2,40})"/g;
      let sm;
      while ((sm = strRe.exec(block)) !== null && targetArr.length < maxLen) {
        const val = ymDecodeJsonString(sm[1]).replace(/^#/, '').trim();
        if (val && !/^(id|slug|name|title|type|url|genre|tag)$/i.test(val) && !targetArr.includes(val)) targetArr.push(val);
      }
    }
  };

  extractNamedArray(/"genres"\s*:\s*\[([^\]]{2,4500})\]/i, result.genres, 20);
  extractNamedArray(/"tags"\s*:\s*\[([^\]]{2,4500})\]/i, result.tags, 25);

  const yearM = normalized.match(/"(?:release_year|releaseYear|year|issue_year)"\s*:\s*"?(19[7-9]\d|20[0-3]\d)"?/i);
  if (yearM) result.year = yearM[1];

  const chCountM = normalized.match(/"(?:chapters_count|chaptersCount|total_chapters|totalChapters)"\s*:\s*(\d{1,5})/i);
  if (chCountM) result.totalChapters = Number(chCountM[1]) || 0;

  return result;
}

function ymExtractDescriptionFromDom($) {
  // 1. Явный блок после заголовка «Описание» (как на yamiko.me)
  let found = '';
  $('h1, h2, h3, h4, div, span, p').each((_, el) => {
    if (found) return;
    const ownText = $(el).clone().children().remove().end().text().replace(/\s+/g, ' ').trim();
    if (/^описание$/i.test(ownText)) {
      const nextText = $(el).next().text().replace(/\s+/g, ' ').trim();
      if (nextText && nextText.length >= 20) {
        found = nextText;
        return;
      }
      const parentClone = $(el).parent().clone();
      parentClone.find('h1, h2, h3, h4').first().remove();
      const parentText = parentClone.text().replace(/\s+/g, ' ').trim();
      if (parentText && parentText.length >= 20) {
        found = parentText;
      }
    }
  });
  if (found) return found.slice(0, 2500);

  // 2. Классические селекторы
  const selText = $('[class*="description"], [class*="synopsis"], [itemprop="description"], [class*="summary"], [class*="about"]').first().text().replace(/\s+/g, ' ').trim();
  if (selText && selText.length >= 15) return selText.slice(0, 2500);

  return ($('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content') || '').replace(/\s+/g, ' ').trim().slice(0, 2500);
}

function ymExtractGenresAndTagsFromDom($) {
  const genres = [];
  const tags = [];
  const pushUnique = (arr, raw, limit) => {
    const clean = String(raw || '').replace(/\s+/g, ' ').replace(/^#/, '').trim();
    if (!clean || clean.length < 2 || clean.length > 42) return;
    if (/^(жанры|теги|жанры и теги|все|ещё|показать|скрыть|добавить|предложить)/i.test(clean)) return;
    if (!arr.includes(clean) && arr.length < limit) arr.push(clean);
  };

  // 1. Приоритет: отдельный раздел «Жанры и теги» (как на yamiko.me)
  let sectionContainer = null;
  $('h1, h2, h3, h4, div, span, p').each((_, el) => {
    if (sectionContainer) return;
    const ownText = $(el).clone().children().remove().end().text().replace(/\s+/g, ' ').trim();
    if (/^жанры\s+и\s+теги$/i.test(ownText)) {
      const parent = $(el).parent();
      const nextEl = $(el).next();
      if (nextEl.length && nextEl.find('a, button, span').length >= 2) {
        sectionContainer = nextEl;
      } else if (parent.length && parent.find('a, button, span').length >= 2) {
        sectionContainer = parent;
      }
    }
  });

  if (sectionContainer) {
    sectionContainer.find('a, button, span').each((_, el) => {
      if ($(el).children().length > 1) return;
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      if (!txt || txt.length < 2 || txt.length > 44) return;
      if (txt.startsWith('#')) {
        pushUnique(tags, txt, 25);
      } else {
        const href = String($(el).attr('href') || '').toLowerCase();
        if (href.includes('tag')) pushUnique(tags, txt, 25);
        else pushUnique(genres, txt, 20);
      }
    });
  }

  // 2. Fallback: стандартные селекторы жанров и тегов
  if (genres.length === 0) {
    $('[class*="genre"] a, [class*="genre"] button, a[href*="genre"], [itemprop="genre"]').each((_, el) => {
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      if (txt.startsWith('#')) pushUnique(tags, txt, 25);
      else pushUnique(genres, txt, 20);
    });
  }
  if (tags.length === 0) {
    $('[class*="tag"] a, [class*="tag"] button, a[href*="tag"]').each((_, el) => {
      pushUnique(tags, $(el).text(), 25);
    });
  }

  return { genres, tags };
}

function ymExtractBestCoverFromDom($, html, pageUrl, title) {
  const host = (() => { try { return new URL(pageUrl).hostname.toLowerCase(); } catch { return ''; } })();
  const isYamiko = host.includes('yamiko');
  const embedded = ymExtractEmbeddedJsonMeta(html, pageUrl);
  const cleanTitle = String(title || '').trim().toLowerCase();

  const candidates = [];
  if (embedded.cover) candidates.push(embedded.cover);

  // 1. Картинка с alt, совпадающим с названием тайтла (на yamiko.me постер слева имеет alt = название)
  if (cleanTitle) {
    $('img').each((_, el) => {
      const alt = String($(el).attr('alt') || '').trim().toLowerCase();
      if (alt && (alt === cleanTitle || alt.includes(cleanTitle) || cleanTitle.includes(alt))) {
        const src = $(el).attr('data-src') || $(el).attr('data-original') || $(el).attr('src');
        if (src) candidates.push(src);
      }
    });
  }

  // 2. Контейнеры постера/обложки/левой колонки
  $('[class*="cover"] img, [class*="poster"] img, [class*="thumb"] img, aside img, figure img, main img').each((_, el) => {
    const cls = String($(el).attr('class') || '').toLowerCase();
    const src = $(el).attr('data-src') || $(el).attr('data-original') || $(el).attr('src');
    if (src && !/avatar|logo|icon|banner/.test(cls)) candidates.push(src);
  });

  // 3. og:image — ТОЛЬКО если это не yamiko.me (на yamiko.me og:image это горизонтальный промо-баннер)
  if (!isYamiko) {
    const ogImg = $('meta[property="og:image"]').attr('content');
    if (ogImg) candidates.push(ogImg);
  }

  for (const cand of candidates) {
    const abs = ymToAbsUrl(pageUrl, cand);
    if (abs && ymIsValidCoverCandidate(abs, pageUrl)) {
      return abs;
    }
  }
  return '';
}

async function ymParseMangaPage(mangaUrl) {
  const html = await ymFetchHtml(mangaUrl, 'https://yamiko.me/catalog');
  const $ = cheerio.load(html);

  const rawTitle =
    $('h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    'Без названия';
  const title = rawTitle
    .replace(/\s*[|—–-].*(ямико|yamiko|читать манхву|читать мангу|онлайн).*$/i, '')
    .trim() || rawTitle;

  const description = '';

  const coverUrl = ymExtractBestCoverFromDom($, html, mangaUrl, title);
  const embedded = ymExtractEmbeddedJsonMeta(html, mangaUrl);
  const domGT = ymExtractGenresAndTagsFromDom($);

  const genres = domGT.genres.length > 0 ? domGT.genres : embedded.genres;
  const tags = domGT.tags.length > 0 ? domGT.tags : embedded.tags;

  let author =
    $('[class*="author"] a, [class*="author"], [itemprop="author"], a[href*="/author"], a[href*="/creator"], a[href*="/person"]').first().text().trim();
  if (!author) {
    const bodyText = $('body').text().replace(/\s+/g, ' ');
    const crM = bodyText.match(/(?:создатели|автор|author)\s*[:\-–—]?\s*([A-Za-zА-Яа-яЁё0-9 ._-]{2,50}?)(?:\s+(?:издатель|общее|возраст|жанры|статус|$))/i);
    if (crM) author = crM[1].trim();
  }
  author = author || 'Yamiko';

  const isYamikoHost = /yamiko\.me/i.test(mangaUrl);
  const chaptersByKey = new Map();
  $('a[href*="/chapter/"]').each((_, el) => {
    const href = $(el).attr('href');
    const absUrl = ymToAbsUrl(mangaUrl, href);
    if (!absUrl || !absUrl.includes('/chapter/')) return;
    if (!mangaHubIsSameMangaChapterUrl(absUrl, mangaUrl)) return;

    const label = $(el).text().trim().replace(/\s+/g, ' ');
    const isFirstChapterBtn = /читать с (?:первой|1-?й) главы|начать чтение|^читать$/i.test(label);
    if (!isFirstChapterBtn && ymIsServiceChapterLinkText(label)) return;

    let num = null;
    if (isFirstChapterBtn) {
      num = 1;
    } else {
      num = ymParseExplicitChapterNumber(label) ?? ymParseChapterNumber(label);
      if (num === null && !isYamikoHost) {
        num = ymParseChapterNumber(absUrl);
      }
    }
    if (num !== null && (!Number.isFinite(num) || num > 5000)) {
      num = null;
    }

    const normTitle = ymNormalizeChapterTitleKey(label);
    const dedupKey = num !== null ? `num:${num}` : `title:${normTitle || absUrl}`;

    if (!chaptersByKey.has(dedupKey)) {
      chaptersByKey.set(dedupKey, {
        url: absUrl,
        num,
        normTitle,
        title: (isFirstChapterBtn ? 'Глава 1' : label) || (num !== null ? `Глава ${num}` : 'Глава'),
      });
    }
  });

  // Добираем главы из встроенного JSON (Next.js / SPA), где часто лежит полный список глав 1..N
  for (const jch of ymExtractChaptersFromEmbeddedJson(html, mangaUrl)) {
    const k = `num:${jch.num}`;
    if (!chaptersByKey.has(k)) {
      chaptersByKey.set(k, {
        url: jch.url,
        num: jch.num,
        normTitle: ymNormalizeChapterTitleKey(jch.title),
        title: jch.title,
      });
    }
  }

  const chapters = Array.from(chaptersByKey.values())
    .map((ch, rawIdx) => ({ ...ch, _rawIdx: rawIdx }))
    .sort((a, b) => {
      if (a.num !== null && b.num !== null && a.num !== b.num) return a.num - b.num;
      if (a.num !== null && b.num === null) return -1;
      if (a.num === null && b.num !== null) return 1;
      return a._rawIdx - b._rawIdx;
    })
    .map(({ _rawIdx, ...rest }) => rest);

  const pageTitleText = ($('title').first().text() || $('meta[property="og:title"]').attr('content') || '').replace(/\s+/g, ' ').trim();
  const titleChapMatch = pageTitleText.match(/(?:^|[,\s—–|-])(\d{1,5})\s*глав(?:а|ы)?(?:\s|[|,—–-]|$)/i);
  const titleChaptersCount = titleChapMatch ? Number(titleChapMatch[1]) : 0;
  const maxParsedChNum = chapters.reduce((m, c) => (c.num != null && c.num <= 5000 ? Math.max(m, Math.ceil(c.num)) : m), 0);
  const totalChapters = Math.max(
    chapters.length,
    maxParsedChNum,
    titleChaptersCount > 0 && titleChaptersCount <= 5000 ? titleChaptersCount : 0,
    embedded.totalChapters > 0 && embedded.totalChapters <= 5000 ? embedded.totalChapters : 0
  );

  const slugPart = new URL(mangaUrl).pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const candidateId = `ym_${slugPart || crypto.createHash('md5').update(mangaUrl).digest('hex').slice(0, 10)}`;

  return {
    manga: {
      candidateId,
      title,
      normTitle: ymNormalizeMangaTitleKey(title),
      author,
      coverRaw: coverUrl,
      description,
      genres,
      tags: tags.length > 0 ? tags : (genres.length > 0 ? genres : ['Yamiko']),
      totalChapters,
      sourceUrl: mangaUrl,
    },
    chapters,
  };
}

function ymExtractNaturalPageOrderKey(urlStr) {
  const cleanNoQ = ymStripQuery(urlStr);
  const matches = [];
  const parts = cleanNoQ.split(/[^a-zA-Z0-9]+/);
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (/^0*\d{1,4}$/.test(seg)) {
      const val = parseInt(seg, 10);
      if (Number.isFinite(val)) {
        matches.push({ num: val, index: i });
      }
    }
  }
  return matches;
}

function ymSortChapterPageUrls(rawUrls) {
  if (!Array.isArray(rawUrls) || rawUrls.length <= 1) {
    return Array.isArray(rawUrls) ? [...rawUrls] : [];
  }

  const enriched = rawUrls.map((u, idx) => {
    const nums = ymExtractNaturalPageOrderKey(u);
    const lastNum = nums.length > 0 ? nums[nums.length - 1].num : null;
    const prefixKey = ymStripQuery(u).replace(/0*\d{1,4}(?=\.(?:jpe?g|png|webp|gif)(?:$|[?#]))/i, '#');
    return { url: u, idx, lastNum, prefixKey };
  });

  const freq = new Map();
  for (const item of enriched) {
    if (item.lastNum !== null) {
      freq.set(item.prefixKey, (freq.get(item.prefixKey) || 0) + 1);
    }
  }

  let dominantPrefix = '';
  let maxFreq = 0;
  for (const [k, c] of freq.entries()) {
    if (c > maxFreq) {
      maxFreq = c;
      dominantPrefix = k;
    }
  }

  if (maxFreq >= 2 && dominantPrefix) {
    enriched.sort((a, b) => {
      const aDom = a.prefixKey === dominantPrefix && a.lastNum !== null;
      const bDom = b.prefixKey === dominantPrefix && b.lastNum !== null;
      if (aDom && bDom && a.lastNum !== b.lastNum) {
        return a.lastNum - b.lastNum;
      }
      return a.idx - b.idx;
    });
  }

  return enriched.map((item) => item.url);
}

function ymUnwrapNextImageUrl(rawUrl, baseUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  try {
    const u = new URL(rawUrl, baseUrl || 'https://yamiko.me');
    if (u.pathname.includes('/_next/image') && u.searchParams.get('url')) {
      const inner = u.searchParams.get('url');
      return ymToAbsUrl(baseUrl || u.origin, inner) || rawUrl;
    }
  } catch (_) {}
  return rawUrl;
}

function ymExtractImageTokensFromText(text) {
  const results = [];
  if (!text || typeof text !== 'string') return results;
  const s = text
    .split('&#x2F;').join('/')
    .split('&amp;').join('&')
    .split('\\u002F').join('/')
    .split('\u002F').join('/')
    .split('\\"').join('"')
    .split('\"').join('"')
    .split('\\\\/').join('/')
    .split('\\/').join('/');

  const tokenRe = /(?:https?:\/\/|\/)[^"'\s<>\\]+\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s<>\\]*)?/gi;
  let m;
  while ((m = tokenRe.exec(s)) !== null) {
    if (m[0]) results.push(m[0]);
  }
  const nextImgRe = /\/_next\/image\?[^"'\s<>\\]+/gi;
  let nm;
  while ((nm = nextImgRe.exec(s)) !== null) {
    const unwrapped = ymUnwrapNextImageUrl(nm[0], 'https://yamiko.me');
    if (unwrapped && unwrapped !== nm[0]) results.push(unwrapped);
  }
  return results;
}

function ymCollectUrlsFromAnyValue(val, baseUrl, outSet) {
  if (!val) return;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return;
    // Декодируем Base64-массивы страниц (например data-scans на mangahub.ru)
    if (trimmed.length >= 24 && trimmed.length <= 200000 && /^[A-Za-z0-9+/=_-]+$/.test(trimmed) && !trimmed.includes('/') && !trimmed.includes('.')) {
      try {
        const decoded = Buffer.from(trimmed.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8').trim();
        if (decoded && (decoded.startsWith('[') || decoded.startsWith('{') || decoded.includes('http'))) {
          ymCollectUrlsFromAnyValue(decoded, baseUrl, outSet);
          return;
        }
      } catch (_) {}
    }
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        const parsed = JSON.parse(trimmed);
        ymCollectUrlsFromAnyValue(parsed, baseUrl, outSet);
        return;
      } catch (_) {}
    }
    const unwrappedTrimmed = ymUnwrapNextImageUrl(trimmed, baseUrl);
    const found = ymExtractImageTokensFromText(unwrappedTrimmed);
    if (found.length > 0) {
      for (const fu of found) {
        const abs = ymToAbsUrl(baseUrl, ymUnwrapNextImageUrl(fu, baseUrl));
        if (abs) outSet.add(abs);
      }
    } else if (/\.(jpe?g|png|webp|avif)(\?|$)/i.test(unwrappedTrimmed)) {
      const abs = ymToAbsUrl(baseUrl, unwrappedTrimmed);
      if (abs) outSet.add(abs);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      ymCollectUrlsFromAnyValue(item, baseUrl, outSet);
    }
    return;
  }
  if (typeof val === 'object') {
    for (const k of Object.keys(val)) {
      ymCollectUrlsFromAnyValue(val[k], baseUrl, outSet);
    }
  }
}

async function ymExtractChapterMetaFromHtml(chapterUrl, fallbackTitle = '', fallbackNum = null) {
  try {
    const html = await ymFetchHtml(chapterUrl, chapterUrl);
    const $ = cheerio.load(html);
    const h1Text = $('h1').first().text().trim().replace(/\s+/g, ' ');
    const ogTitle = ($('meta[property="og:title"]').attr('content') || '').trim().replace(/\s+/g, ' ');
    const docTitle = $('title').first().text().trim().replace(/\s+/g, ' ');
    const crumbText = $('[class*="breadcrumb"], nav').text().replace(/\s+/g, ' ').trim();

    const parsedNum =
      ymParseChapterNumber(h1Text) ??
      ymParseChapterNumber(ogTitle) ??
      ymParseChapterNumber(docTitle) ??
      ymParseChapterNumber(crumbText) ??
      (fallbackNum !== null && Number.isFinite(Number(fallbackNum)) ? Number(fallbackNum) : null);

    const bestTitle =
      (h1Text && !/^глава$/i.test(h1Text) ? h1Text : '') ||
      (ogTitle && !/^глава$/i.test(ogTitle) ? ogTitle : '') ||
      (fallbackTitle && !/^глава$/i.test(fallbackTitle) ? fallbackTitle : '') ||
      (parsedNum !== null ? `Глава ${parsedNum}` : 'Глава');

    return {
      html,
      num: parsedNum,
      title: bestTitle,
    };
  } catch {
    return {
      html: null,
      num: fallbackNum !== null && Number.isFinite(Number(fallbackNum)) ? Number(fallbackNum) : null,
      title: fallbackTitle || (fallbackNum !== null ? `Глава ${fallbackNum}` : 'Глава'),
    };
  }
}

function ymFilterDominantPagePrefix(urls) {
  if (!Array.isArray(urls) || urls.length < 4) return Array.isArray(urls) ? urls : [];
  const prefixCounts = new Map();
  const getDirPrefix = (u) => {
    try {
      const parsed = new URL(u);
      const rootHost = parsed.hostname.replace(/^[a-z0-9-]+\.(?=[a-z0-9-]+\.[a-z]{2,}$)/i, '');
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length <= 1) return rootHost;
      return `${rootHost}/${parts.slice(0, -1).join('/')}`;
    } catch {
      return '';
    }
  };
  for (const u of urls) {
    const p = getDirPrefix(u);
    if (p) prefixCounts.set(p, (prefixCounts.get(p) || 0) + 1);
  }
  let topPrefix = '';
  let topCount = 0;
  for (const [p, c] of prefixCounts.entries()) {
    if (c > topCount) { topCount = c; topPrefix = p; }
  }
  // Если подавляющее большинство страниц (>= 3 и >= 60%) лежат в одной папке главы, отбрасываем случайные промо-баннеры из других путей
  if (topPrefix && topCount >= 3 && topCount / urls.length >= 0.6) {
    return urls.filter((u) => getDirPrefix(u) === topPrefix);
  }
  return urls;
}

async function ymParseChapterImages(chapterUrl, excludeCoverUrl = '') {
  const html = await ymFetchHtml(chapterUrl, chapterUrl);
  const $ = cheerio.load(html);

  const excludedNoQuery = new Set();
  const addExclude = (raw) => {
    const abs = ymToAbsUrl(chapterUrl, raw);
    if (abs) excludedNoQuery.add(ymStripQuery(abs).toLowerCase());
  };
  if (excludeCoverUrl) addExclude(excludeCoverUrl);
  addExclude($('meta[property="og:image"]').attr('content'));
  addExclude($('meta[property="og:image:secure_url"]').attr('content'));
  addExclude($('meta[name="twitter:image"]').attr('content'));
  addExclude($('meta[property="twitter:image"]').attr('content'));
  addExclude($('link[rel="image_src"]').attr('href'));

  const candidateSet = new Set();

  const shouldSkipUrl = (abs) => {
    if (!abs) return true;
    const noQ = ymStripQuery(abs).toLowerCase();
    if (excludedNoQuery.has(noQ)) return true;
    if (ymIsNonPageAssetUrl(abs)) return true;
    return false;
  };

  // Сканируем только body, чтобы <head> и meta og:image никогда не попали в страницы
  const readerImgs = $('body [class*="reader"] img, body [class*="chapter"] img, body [class*="page"] img, body main img, body article img');
  const imgNodes = readerImgs.length >= 2 ? readerImgs : $('body img');

  imgNodes.each((_, el) => {
    const cls = String($(el).attr('class') || '').toLowerCase();
    const alt = String($(el).attr('alt') || '').toLowerCase();
    if (/cover|poster|avatar|logo|icon|thumb|emoji|banner|promo|share|card/.test(`${cls} ${alt}`)) {
      return;
    }
    const attribs = el && el.attribs ? el.attribs : {};
    for (const [attrName, attrVal] of Object.entries(attribs)) {
      if (!attrVal) continue;
      if (attrName === 'src' || attrName === 'srcset' || attrName.startsWith('data-')) {
        ymCollectUrlsFromAnyValue(attrVal, chapterUrl, candidateSet);
      }
    }
  });

  $('body [data-pages], body [data-images], body [data-chapter-pages], body [data-scans]').each((_, el) => {
    const attribs = el && el.attribs ? el.attribs : {};
    for (const [attrName, attrVal] of Object.entries(attribs)) {
      if (!attrVal) continue;
      if (attrName.startsWith('data-')) {
        ymCollectUrlsFromAnyValue(attrVal, chapterUrl, candidateSet);
      }
    }
  });

  $('body picture source').each((_, el) => {
    ymCollectUrlsFromAnyValue($(el).attr('srcset') || $(el).attr('data-srcset') || '', chapterUrl, candidateSet);
  });

  // ВСЕГДА сканируем body HTML и встроенные JSON/script данные (в SPA/Next.js в DOM часто только 2 первые <img>, а остальные 30+ в скриптах)
  const bodyOnlyHtml = html.replace(/<head[\s\S]*?<\/head>/gi, '');
  ymCollectUrlsFromAnyValue(bodyOnlyHtml, chapterUrl, candidateSet);

  const images = [];
  for (const abs of candidateSet) {
    if (!shouldSkipUrl(abs) && !images.includes(abs)) {
      images.push(abs);
    }
  }

  let sorted = ymSortChapterPageUrls(ymFilterDominantPagePrefix(images));
  if (sorted.length <= 2 && BROWSER_PROXY_URL) {
    try {
      console.warn(`[BrowserProxy Fallback][Auto] ymParseChapterImages -> ${chapterUrl} (обычный парсер нашёл ${sorted.length} стр.)`);
      const proxied = await extractChapterPagesViaBrowserProxy(chapterUrl, { priority: 1 });
      if (proxied && Array.isArray(proxied.pages) && proxied.pages.length > sorted.length) {
        const filtered = proxied.pages.filter((u) => !shouldSkipUrl(u));
        if (filtered.length > sorted.length) {
          sorted = ymSortChapterPageUrls(ymFilterDominantPagePrefix(filtered));
        }
      }
    } catch (pxErr) {
      console.warn(`[BrowserProxy Fallback][Auto] ошибка на ${chapterUrl}:`, pxErr.message || pxErr);
    }
  }
  return sorted;
}

function ymIsBrokenOrExternalCover(coverVal) {
  const s = String(coverVal || '').trim();
  if (!s) return true;
  if (s.startsWith('/api/proxy-image') || s.startsWith('/uploads/')) return false;
  return /^https?:\/\//i.test(s);
}

async function ymResolveCanonicalManga(parsedManga, chaptersCount, summary, botSlot = null) {
  const { rows: allMangas } = await pool.query(
    'SELECT id, title, cover, author, description, tags, chapters_count FROM public.mangas'
  );

  const byId = new Map();
  const byNormTitle = new Map();

  for (const row of allMangas) {
    if (row.id) byId.set(String(row.id), row);
    const norm = ymNormalizeMangaTitleKey(row.title);
    if (norm && !byNormTitle.has(norm)) {
      byNormTitle.set(norm, row);
    }
  }

  const existing =
    byId.get(parsedManga.candidateId) ||
    (parsedManga.normTitle ? byNormTitle.get(parsedManga.normTitle) : null) ||
    null;

  const targetId = existing ? String(existing.id) : parsedManga.candidateId;
  let resolvedCoverUrl = existing && existing.cover ? String(existing.cover) : '';

  if (parsedManga.coverRaw && ymIsBrokenOrExternalCover(resolvedCoverUrl)) {
    try {
      const mirrored = await ymMirrorImage(
        parsedManga.coverRaw,
        `${targetId}_cover`,
        parsedManga.sourceUrl,
        { asDocument: false, botSlot }
      );
      if (mirrored) {
        resolvedCoverUrl = mirrored;
      }
    } catch (err) {
      summary.errors.push(`Обложка «${parsedManga.title}»: ${err.message || err}`);
      if (!resolvedCoverUrl) resolvedCoverUrl = parsedManga.coverRaw;
    }
  }

  const rawTagsSource =
    existing && Array.isArray(existing.tags) && existing.tags.length > 0
      ? existing.tags
      : Array.isArray(parsedManga.tags)
        ? parsedManga.tags
        : ['Yamiko'];
  const filteredTags = rawTagsSource
    .map((t) => String(t || '').trim())
    .filter((t) => t && t.toLowerCase() !== 'вк');
  const cleanTags = filteredTags.length > 0 ? filteredTags : ['Yamiko'];

  const mangaRow = {
    id: targetId,
    title: (existing && existing.title) || parsedManga.title,
    author: (existing && existing.author) || parsedManga.author,
    cover: resolvedCoverUrl,
    description: (existing && existing.description) || '',
    is_hidden: false,
    tags: cleanTags,
    chapters_count: Math.max(Number((existing && existing.chapters_count) || 0), Number(chaptersCount || 0)),
  };

  if (existing) {
    summary.skippedDuplicateMangas += 1;
    if (resolvedCoverUrl && resolvedCoverUrl !== existing.cover) {
      await pool.query(
        'UPDATE public.mangas SET cover = $1, is_hidden = FALSE WHERE id = $2',
        [resolvedCoverUrl, targetId]
      );
    }
    await syncMangaAndChapterToSupabaseGateway(mangaRow, null);
    summary.syncedMangas.push({ id: targetId, title: mangaRow.title, cover: resolvedCoverUrl, status: 'existing_synced' });
    return { mangaId: targetId, mangaRow, isDuplicate: true };
  }

  await pool.query(
    `INSERT INTO public.mangas (id, title, author, cover, description, is_hidden, tags, chapters_count) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, author = COALESCE(NULLIF(EXCLUDED.author, ''), public.mangas.author), cover = COALESCE(NULLIF(EXCLUDED.cover, ''), public.mangas.cover), description = COALESCE(NULLIF(EXCLUDED.description, ''), public.mangas.description), is_hidden = FALSE`,
    [
      mangaRow.id,
      mangaRow.title,
      mangaRow.author,
      mangaRow.cover,
      mangaRow.description,
      mangaRow.is_hidden,
      cleanTags,
      mangaRow.chapters_count,
    ]
  );

  await syncMangaAndChapterToSupabaseGateway(mangaRow, null);
  summary.createdMangas.push({ id: mangaRow.id, title: mangaRow.title, cover: resolvedCoverUrl });
  summary.syncedMangas.push({ id: mangaRow.id, title: mangaRow.title, cover: resolvedCoverUrl, status: 'created_synced' });
  return { mangaId: mangaRow.id, mangaRow, isDuplicate: false };
}

async function ymLoadExistingChapterIndexes(mangaId) {
  const { rows } = await pool.query(
    'SELECT chapter_number, title, pages FROM public.chapters WHERE manga_id = $1',
    [String(mangaId)]
  );

  const existingNumbers = new Set();
  const existingNormTitles = new Set();
  const existingPageSigs = new Set();
  const existingChapterPagesMap = new Map();
  let maxSeq = 0;

  for (const row of rows) {
    const seq = Number(row.chapter_number);
    if (Number.isFinite(seq)) {
      existingNumbers.add(seq);
      if (seq > maxSeq) maxSeq = seq;
    }

    const normTitle = ymNormalizeChapterTitleKey(row.title);
    if (normTitle) existingNormTitles.add(normTitle);

    const parsedNum = ymParseChapterNumber(row.title);
    if (parsedNum !== null) existingNumbers.add(parsedNum);

    let pagesArr = row.pages;
    if (typeof pagesArr === 'string') {
      try { pagesArr = JSON.parse(pagesArr); } catch { pagesArr = []; }
    }
    const cleanPages = Array.isArray(pagesArr) ? pagesArr.filter(Boolean) : [];
    const sig = ymBuildPagesSignature(cleanPages);
    if (sig) existingPageSigs.add(sig);

    const chapInfo = {
      chapterNumber: seq,
      title: row.title || '',
      pages: cleanPages,
      pagesCount: cleanPages.length,
    };
    if (Number.isFinite(seq)) {
      existingChapterPagesMap.set(`num:${seq}`, chapInfo);
    }
    if (normTitle) {
      existingChapterPagesMap.set(`title:${normTitle}`, chapInfo);
    }
  }

  return {
    existingNumbers,
    existingNormTitles,
    existingPageSigs,
    existingChapterPagesMap,
    maxSeq,
  };
}

async function ymSaveAndSyncChapter(mangaId, mangaTitle, chapterSeq, chapterTitle, storedPages) {
  const payloadPages = JSON.stringify(storedPages);
  const existingByNum = await pool.query(
    'SELECT id FROM public.chapters WHERE manga_id = $1 AND chapter_number = $2 LIMIT 1',
    [String(mangaId), Number(chapterSeq)]
  );

  if (existingByNum.rows.length > 0) {
    await pool.query(
      `UPDATE public.chapters SET title = $3, pages = $4::jsonb, source_library = 'Yamiko' WHERE manga_id = $1 AND chapter_number = $2`,
      [String(mangaId), Number(chapterSeq), chapterTitle, payloadPages]
    );
  } else {
    await pool.query(
      `INSERT INTO public.chapters (manga_id, chapter_number, title, pages, source_library) VALUES ($1, $2, $3, $4::jsonb, 'Yamiko')`,
      [String(mangaId), Number(chapterSeq), chapterTitle, payloadPages]
    );
  }

  const countRes = await pool.query(
    'UPDATE public.mangas SET chapters_count = (SELECT COUNT(*)::int FROM public.chapters WHERE manga_id = $1) WHERE id = $1 RETURNING chapters_count',
    [String(mangaId)]
  );
  const realCount = countRes.rows[0] ? Number(countRes.rows[0].chapters_count || 0) : undefined;

  await syncMangaAndChapterToSupabaseGateway(
    realCount !== undefined ? { id: String(mangaId), chapters_count: realCount, _partialUpdate: true } : null,
    {
      manga_id: String(mangaId),
      chapter_number: Number(chapterSeq),
      title: chapterTitle,
      pages: storedPages,
      source_library: 'Yamiko',
    }
  );
}

async function runYamikoImport({
  urls = [],
  maxMangas = 10,
  maxCatalogPages = 1,
  maxChapters = 10,
  mangaDelayMs = 2500,
  chapterDelayMs = 1800,
  pageDelayMs = 450,
  forceRestart = false,
} = {}) {
  if (isYamikoImportRunning && !forceRestart) {
    return { skipped: true, reason: 'already_running' };
  }

  const rawInputUrls = Array.from(
    new Set(
      (Array.isArray(urls) ? urls : [urls])
        .map((u) => String(u || '').trim())
        .filter((u) => /^https?:\/\//i.test(u))
    )
  );

  if (rawInputUrls.length === 0) {
    throw new Error('Укажите URL главной страницы, каталога или страницы манги на yamiko.me');
  }

  yamikoLastConfig = { urls: rawInputUrls, maxMangas, maxCatalogPages, maxChapters };

  const myCycleToken = ++yamikoCycleToken;
  isYamikoImportRunning = true;
  yamikoImportLastRunAt = new Date().toISOString();
  yamikoLiveBots = {};
  yamikoSkipBots.clear();
  yamikoSkippedInCycle.clear();

  // Забираем список пропусков после сброса и СРАЗУ очищаем (действует ровно 1 цикл!)
  const excludeFromPrevCycle = new Set(yamikoSkipOnceUrls);
  yamikoSkipOnceUrls.clear();

  const limitMangas = Math.max(1, Math.min(50, Number(maxMangas) || 10));
  const limitCatalogPages = Math.max(1, Math.min(10, Number(maxCatalogPages) || 1));
  const limitChapters = Math.max(1, Math.min(100, Number(maxChapters) || 10));
  const mDelay = Math.max(500, Math.min(20000, Number(mangaDelayMs) || 2500));
  const chapDelay = Math.max(500, Math.min(15000, Number(chapterDelayMs) || 1800));
  const pgDelay = Math.max(150, Math.min(5000, Number(pageDelayMs) || 450));

  // Небольшой запас тайтлов (+6), чтобы при ошибке/пропуске бот сразу брал следующий и не простаивал
  const discoverQuota = Math.min(60, limitMangas + 6);

  const summary = {
    cycleToken: myCycleToken,
    startedAt: yamikoImportLastRunAt,
    inputUrls: rawInputUrls,
    skippedFromPrevCycleCount: excludeFromPrevCycle.size,
    discoveredMangaUrls: [],
    createdMangas: [],
    syncedMangas: [],
    skippedDuplicateMangas: 0,
    addedChapters: [],
    syncedChapters: [],
    skippedDuplicateChapters: 0,
    errors: [],
  };

  const processedMangaIdsInRun = new Set();

  try {
    await ensureVkMangaAndChaptersSchema();

    const targetMangaUrls = [];
    const seenTargetUrls = new Set();
    const forcedChapterByMangaUrl = new Map();

    for (const srcUrl of rawInputUrls) {
      if (targetMangaUrls.length >= discoverQuota) break;
      if (ymIsChapterPageUrl(srcUrl)) {
        const parentMangaUrl = ymDeriveMangaUrlFromChapterUrl(srcUrl);
        if (parentMangaUrl) {
          const canonParent = ymCanonicalMangaUrl(parentMangaUrl);
          if (!forcedChapterByMangaUrl.has(canonParent)) {
            forcedChapterByMangaUrl.set(canonParent, []);
          }
          forcedChapterByMangaUrl.get(canonParent).push(srcUrl);
          if (!seenTargetUrls.has(canonParent) && !excludeFromPrevCycle.has(canonParent) && targetMangaUrls.length < discoverQuota) {
            seenTargetUrls.add(canonParent);
            targetMangaUrls.push(canonParent);
          }
          continue;
        }
      }
      try {
        const found = await ymDiscoverMangaUrls(
          srcUrl,
          limitCatalogPages,
          discoverQuota - targetMangaUrls.length,
          excludeFromPrevCycle
        );
        for (const u of found) {
          if (!seenTargetUrls.has(u) && targetMangaUrls.length < discoverQuota) {
            seenTargetUrls.add(u);
            targetMangaUrls.push(u);
          }
        }
      } catch (discErr) {
        summary.errors.push(`Поиск тайтлов на ${srcUrl}: ${discErr.message || discErr}`);
      }
    }

    summary.discoveredMangaUrls = targetMangaUrls;
    yamikoCurrentCycleUrls = [...targetMangaUrls];

    // 1 манга на 1 бота одновременно (максимум 3 бота из 4, чтобы 4-й бот всегда оставался свободным!)
    const maxYamikoBots = TG_ACTIVE_BOTS.length >= 2
      ? Math.min(3, TG_ACTIVE_BOTS.length - 1)
      : 1;
    const workerCount = Math.min(maxYamikoBots, Math.max(1, targetMangaUrls.length));
    let nextMangaCursor = 0;

    console.log(`[Yamiko Cycle #${myCycleToken}] Тайтлов в пуле=${targetMangaUrls.length}, пропущено с прошлого цикла=${excludeFromPrevCycle.size}, ботов=${workerCount} (слоты #1..#${workerCount}, свободный бот=#${TG_ACTIVE_BOTS.length >= 2 ? TG_ACTIVE_BOTS.length : 1})`);

    const isCycleAborted = () => myCycleToken !== yamikoCycleToken;
    const shouldSkipCurrentManga = (botNum, mangaUrl) =>
      isCycleAborted() || yamikoSkipBots.has(botNum) || yamikoSkippedInCycle.has(mangaUrl);

    const runYamikoBotWorker = async (botSlot) => {
      const botNum = TG_ACTIVE_BOTS[botSlot]?.botIndex || (botSlot + 1);
      if (botSlot > 0) {
        await ymSleep(botSlot * 2500);
      }

      while (!isCycleAborted()) {
        const currentIdx = nextMangaCursor++;
        if (currentIdx >= targetMangaUrls.length) break;

        const mangaUrl = targetMangaUrls[currentIdx];
        if (yamikoSkippedInCycle.has(mangaUrl)) continue;
        yamikoSkipBots.delete(botNum);

        if (currentIdx >= workerCount) {
          await ymJitter(mDelay);
        }
        if (isCycleAborted()) break;

        try {
          updateYamikoBotState(botNum, {
            state: 'parsing_manga',
            mangaUrl,
            mangaTitle: '',
            currentChapter: null,
            lastError: null,
          });
          console.log(`[Yamiko Bot #${botNum}] Старт манги: ${mangaUrl}`);

          const { manga, chapters: parsedChapters } = await ymParseMangaPage(mangaUrl);
          if (shouldSkipCurrentManga(botNum, mangaUrl)) {
            console.log(`[Yamiko Bot #${botNum}] Пропущена манга: ${manga.title}`);
            yamikoSkipBots.delete(botNum);
            continue;
          }

          const combinedMap = new Map();
          for (const c of parsedChapters) {
            const k = c.num !== null && Number.isFinite(c.num) ? `num:${c.num}` : ymStripQuery(c.url);
            if (!combinedMap.has(k)) combinedMap.set(k, c);
          }
          const explicitChapUrls = forcedChapterByMangaUrl.get(ymCanonicalMangaUrl(mangaUrl)) || [];
          for (const exUrl of explicitChapUrls) {
            const num = ymParseChapterNumber(exUrl);
            const k = num !== null && Number.isFinite(num) ? `num:${num}` : ymStripQuery(exUrl);
            if (!combinedMap.has(k)) {
              combinedMap.set(k, {
                url: exUrl,
                num,
                normTitle: num !== null ? `глава ${num}` : ymNormalizeChapterTitleKey(exUrl),
                title: num !== null ? `Глава ${num}` : 'Глава',
              });
            }
          }
          const chapters = Array.from(combinedMap.values())
            .map((c, idx) => ({ ...c, _idx: idx }))
            .sort((a, b) => {
              if (a.num !== null && b.num !== null && a.num !== b.num) return a.num - b.num;
              if (a.num !== null && b.num === null) return -1;
              if (a.num === null && b.num !== null) return 1;
              return a._idx - b._idx;
            })
            .map(({ _idx, ...rest }) => rest);

          const { mangaId, mangaRow } = await ymResolveCanonicalManga(manga, chapters.length, summary, botSlot);

          if (processedMangaIdsInRun.has(mangaId)) {
            summary.skippedDuplicateMangas += 1;
            continue;
          }
          processedMangaIdsInRun.add(mangaId);

          const idx = await ymLoadExistingChapterIndexes(mangaId);
          let savedForManga = 0;

          const ymChaptersByNum = new Map();
          for (const ch of chapters) {
            if (ch && ch.num != null && Number.isFinite(Number(ch.num))) {
              const n = Math.floor(Number(ch.num));
              if (n >= 0 && n <= 5000 && !ymChaptersByNum.has(n)) {
                ymChaptersByNum.set(n, { chapter: ch.title || `Глава ${n}`, chapterNumber: n, chapterUrl: ch.url });
              }
            }
          }
          try {
            const savedLinksRes = await pool.query(
              'SELECT chapter_number, chapter_label, chapter_url FROM public.manga_hub_chapter_links WHERE manga_id = $1 AND chapter_number IS NOT NULL',
              [String(mangaId)]
            );
            for (const lr of savedLinksRes.rows) {
              const ln = Math.floor(Number(lr.chapter_number));
              if (ln >= 0 && ln <= 5000 && lr.chapter_url && !ymChaptersByNum.has(ln)) {
                ymChaptersByNum.set(ln, {
                  chapter: lr.chapter_label || `Глава ${ln}`,
                  chapterNumber: ln,
                  chapterUrl: lr.chapter_url,
                });
              }
            }
          } catch (_) {}

          const highestFound = Array.from(ymChaptersByNum.keys()).reduce((m, n) => Math.max(m, n), 0);
          const remoteTotal = Math.max(
            Number(manga.totalChapters || 0) <= 5000 ? Number(manga.totalChapters || 0) : 0,
            highestFound
          );
          const parsedPseudoManga = {
            sourceUrl: mangaUrl,
            source: 'Yamiko',
            cover: manga.coverRaw || '',
            totalChapters: remoteTotal,
          };
          const sortedFoundNums = Array.from(ymChaptersByNum.keys()).sort((a, b) => a - b);
          const minFoundNum = sortedFoundNums.length > 0 ? sortedFoundNums[0] : 1;
          let startNum = 1;
          if (ymChaptersByNum.has(0) && !idx.existingChapterPagesMap.has('num:0')) {
            startNum = 0;
          } else if (idx.maxSeq === 0 && !ymChaptersByNum.has(1) && minFoundNum > 1 && minFoundNum <= 30 && remoteTotal <= 30) {
            startNum = minFoundNum;
          }
          const maxExpected = Math.max(remoteTotal, idx.maxSeq + limitChapters, startNum, 1);
          let prevChapUrl = ymChaptersByNum.get(startNum)?.chapterUrl || ymChaptersByNum.get(1)?.chapterUrl || null;
          let skippedForManga = 0;

          for (let expectedNum = startNum; expectedNum <= maxExpected && savedForManga < limitChapters; expectedNum++) {
            if (shouldSkipCurrentManga(botNum, mangaUrl)) {
              console.log(`[Yamiko Bot #${botNum}] Пропуск «${mangaRow.title}» — переход к следующему тайтлу`);
              yamikoSkipBots.delete(botNum);
              break;
            }

            const existingChap = idx.existingChapterPagesMap.get(`num:${expectedNum}`) || null;
            if (existingChap && existingChap.pagesCount > 2) {
              summary.skippedDuplicateChapters += 1;
              skippedForManga += 1;
              const knownRef = ymChaptersByNum.get(expectedNum);
              prevChapUrl = knownRef?.chapterUrl || mangaHubBuildSequentialChapterUrl(mangaUrl, prevChapUrl, expectedNum) || prevChapUrl;
              continue;
            }

            await ymJitter(chapDelay);
            if (shouldSkipCurrentManga(botNum, mangaUrl)) {
              yamikoSkipBots.delete(botNum);
              break;
            }

            updateYamikoBotState(botNum, {
              state: 'downloading_chapter',
              mangaUrl,
              mangaTitle: mangaRow.title,
              currentChapter: expectedNum,
            });

            try {
              const targetChap = await mangaHubFindNextSequentialChapter(parsedPseudoManga, ymChaptersByNum, expectedNum, prevChapUrl, remoteTotal, mangaId);
              if (!targetChap || !targetChap.chapterUrl) {
                const reasonMsg = `не найдена Глава ${expectedNum} (в БД уже ${skippedForManga}, на источнике ~${remoteTotal}, найдено ссылок=${ymChaptersByNum.size})`;
                console.warn(`[Yamiko Bot #${botNum}] Пропуск «${mangaRow.title}»: ${reasonMsg}`);
                if (expectedNum <= remoteTotal || savedForManga === 0) {
                  summary.errors.push(`[Bot #${botNum}] «${mangaRow.title}»: ${reasonMsg}`);
                }
                break; // Личный сброс тайтла для бота — сразу переходит к следующему
              }
              prevChapUrl = targetChap.chapterUrl;
              const resolvedTitle = mangaHubCleanChapterTitle(targetChap.chapter || `Глава ${expectedNum}`, expectedNum);
              if (!mcityIsRussianChapter({ title: resolvedTitle })) {
                summary.skippedDuplicateChapters += 1;
                continue;
              }

              const rawPages = Array.isArray(targetChap._prefetchedPages) && targetChap._prefetchedPages.length > 0
                ? targetChap._prefetchedPages
                : await ymParseChapterImages(targetChap.chapterUrl, manga.coverRaw);
              if (!rawPages.length) {
                throw new Error('Страницы не найдены');
              }

              // Все страницы этой манги грузятся СТРОГО через своего выделенного бота (botSlot)
              const storedPages = await mirrorPagesInParallel(
                rawPages,
                (p) => `${mangaId}_ch${expectedNum}_p${p + 1}`,
                targetChap.chapterUrl,
                {
                  fixedBotSlot: botSlot,
                  pauseMs: Math.min(260, pgDelay),
                  shouldAbort: () => shouldSkipCurrentManga(botNum, mangaUrl),
                }
              );

              if (shouldSkipCurrentManga(botNum, mangaUrl)) {
                yamikoSkipBots.delete(botNum);
                break;
              }
              if (!storedPages.length) {
                throw new Error('Не удалось сохранить страницы в Telegram');
              }

              await ymSaveAndSyncChapter(mangaId, mangaRow.title, expectedNum, resolvedTitle, storedPages);
              await pool.query(
                `INSERT INTO public.manga_hub_chapter_links (manga_id, chapter_key, chapter_label, chapter_number, source_name, source_url, chapter_url, last_seen_at)
                 VALUES ($1, $2, $3, $4, 'Yamiko', $5, $6, NOW())
                 ON CONFLICT (manga_id, chapter_key, chapter_url) DO UPDATE SET last_seen_at = NOW()`,
                [String(mangaId), `n:${expectedNum}`, resolvedTitle, expectedNum, mangaUrl, targetChap.chapterUrl]
              ).catch(() => {});
              idx.existingNumbers.add(expectedNum);
              idx.existingChapterPagesMap.set(`num:${expectedNum}`, {
                chapterNumber: expectedNum,
                title: resolvedTitle,
                pages: storedPages,
                pagesCount: storedPages.length,
              });
              if (expectedNum > idx.maxSeq) idx.maxSeq = expectedNum;

              savedForManga += 1;
              updateYamikoBotState(botNum, {
                state: 'saved_chapter',
                mangaUrl,
                mangaTitle: mangaRow.title,
                currentChapter: expectedNum,
                savedChapters: ((yamikoLiveBots[`bot_${botNum}`]?.savedChapters || 0) + 1),
              });
              console.log(`[Yamiko Bot #${botNum}] «${mangaRow.title}» — сохранена ${resolvedTitle} (${storedPages.length} стр.)`);
              const addedInfo = {
                mangaId,
                mangaTitle: mangaRow.title,
                chapterNumber: expectedNum,
                chapterTitle: resolvedTitle,
                pagesCount: storedPages.length,
                botIndex: botNum,
              };
              summary.addedChapters.push(addedInfo);
              summary.syncedChapters.push(addedInfo);
            } catch (chErr) {
              // Ошибка при загрузке главы (таймаут, 429 и т.д.) -> личный сброс и немедленный переход к следующему тайтлу
              const errMsg = chErr.message || String(chErr);
              console.warn(`[Yamiko Bot #${botNum}] Ошибка на «${mangaRow.title}» гл.${expectedNum} (${errMsg}) -> переход к следующему тайтлу`);
              updateYamikoBotState(botNum, {
                state: 'switching_after_error',
                mangaUrl,
                mangaTitle: mangaRow.title,
                currentChapter: expectedNum,
                lastError: errMsg,
                errorsCount: ((yamikoLiveBots[`bot_${botNum}`]?.errorsCount || 0) + 1),
              });
              summary.errors.push(`[Bot #${botNum}] «${mangaRow.title}» Глава ${expectedNum}: ${errMsg}`);
              break;
            }
          }
        } catch (mErr) {
          // Ошибка на самой манге -> личный сброс и немедленный переход к следующему тайтлу
          const errMsg = mErr.message || String(mErr);
          console.warn(`[Yamiko Bot #${botNum}] Ошибка манги ${mangaUrl} (${errMsg}) -> переход к следующему тайтлу`);
          updateYamikoBotState(botNum, {
            state: 'switching_after_error',
            mangaUrl,
            lastError: errMsg,
            errorsCount: ((yamikoLiveBots[`bot_${botNum}`]?.errorsCount || 0) + 1),
          });
          summary.errors.push(`[Bot #${botNum}] URL ${mangaUrl}: ${errMsg}`);
        }
      }
      updateYamikoBotState(botNum, { state: isCycleAborted() ? 'reset' : 'idle' });
    };

    await Promise.all(Array.from({ length: workerCount }, (_, slot) => runYamikoBotWorker(slot)));
  } catch (err) {
    summary.error = err.message || String(err);
    throw err;
  } finally {
    summary.finishedAt = new Date().toISOString();
    yamikoImportLastSummary = summary;
    if (myCycleToken === yamikoCycleToken) {
      isYamikoImportRunning = false;
    }
  }

  return summary;
}

app.post('/api/admin/yamiko-import', async (req, res) => {
  try {
    const body = req.body || {};
    const urls = Array.isArray(body.urls)
      ? body.urls
      : [body.url || body.mangaUrl || body.manga_url].filter(Boolean);

    const report = await runYamikoImport({
      urls,
      maxMangas: body.maxMangas ?? body.max_mangas ?? 10,
      maxCatalogPages: body.maxCatalogPages ?? body.max_catalog_pages ?? 1,
      maxChapters: body.maxChapters ?? body.max_chapters ?? 10,
      mangaDelayMs: body.mangaDelayMs ?? body.manga_delay_ms ?? 2500,
      chapterDelayMs: body.chapterDelayMs ?? body.chapter_delay_ms ?? 1800,
      pageDelayMs: body.pageDelayMs ?? body.page_delay_ms ?? 450,
    });
    return res.json({ success: true, report });
  } catch (err) {
    console.error('POST /api/admin/yamiko-import:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка импорта с yamiko.me' });
  }
});

// Сброс текущего цикла: тайтлы текущего цикла пропускаются ровно на 1 следующий цикл, сразу стартует новый цикл
app.post('/api/admin/yamiko-import/reset-cycle', async (_req, res) => {
  try {
    const prevUrls = Array.isArray(yamikoCurrentCycleUrls) ? [...yamikoCurrentCycleUrls] : [];
    yamikoSkipOnceUrls = new Set(prevUrls);
    yamikoCycleToken += 1;
    isYamikoImportRunning = false;

    setTimeout(() => {
      runYamikoImport({ ...yamikoLastConfig, forceRestart: true }).catch((err) => {
        console.error('[Yamiko Reset-Cycle]:', err && err.message ? err.message : err);
      });
    }, 300);

    return res.json({
      success: true,
      message: 'Цикл сброшен. Запущен новый цикл с другими тайтлами.',
      skippedForNextCycleCount: prevUrls.length,
      cycleToken: yamikoCycleToken + 1,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Ошибка сброса цикла' });
  }
});

// Пропуск манги для конкретного бота (или по mangaUrl) в текущем цикле
app.post('/api/admin/yamiko-import/skip-manga', async (req, res) => {
  try {
    const botIndex = Number(req.body?.botIndex || 0);
    const mangaUrl = String(req.body?.mangaUrl || '').trim();
    if (!botIndex && !mangaUrl) {
      return res.status(400).json({ success: false, error: 'Укажите botIndex или mangaUrl' });
    }
    if (botIndex > 0) yamikoSkipBots.add(botIndex);
    if (mangaUrl) yamikoSkippedInCycle.add(mangaUrl);
    return res.json({ success: true, botIndex: botIndex || null, mangaUrl: mangaUrl || null });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Ошибка пропуска манги' });
  }
});

app.get('/api/admin/yamiko-import/status', (_req, res) => {
  return res.json({
    success: true,
    running: isYamikoImportRunning,
    cycleToken: yamikoCycleToken,
    timeoutMs: REQUEST_TIMEOUT_MS,
    lastRunAt: yamikoImportLastRunAt,
    currentCycleUrlsCount: yamikoCurrentCycleUrls.length,
    unavailableBots: Array.from(tgUnavailableBots.entries())
      .filter(([, info]) => info.retryAt > Date.now())
      .map(([botIndex, info]) => ({ botIndex, reason: info.reason })),
    liveBots: Object.values(yamikoLiveBots),
    lastSummary: yamikoImportLastSummary,
  });
});

// ============================================================================
// MCITY MANGA HUB — КАТАЛОГ, ОЧЕРЕДЬ ЗАКАЧКИ В TELEGRAM И АВТООБНОВЛЕНИЕ ГЛАВ
// Поддерживаемые площадки: mangashi.org, mangahub.ru, yamiko.me
// ============================================================================
const MANGA_HUB_ALLOWED_HOSTS = new Set([
  'mangahub.ru', 'www.mangahub.ru',
  'yamiko.me', 'www.yamiko.me',
  'mangashi.org', 'www.mangashi.org',
  'manga-shi.org', 'www.manga-shi.org',
  'mangabuff.ru', 'www.mangabuff.ru',
]);

let mangaHubScanRunning = false;
let mangaHubLastScanAt = null;
let mangaHubLastScanSummary = null;
let mangaHubDownloadWorkerActive = false;
let mangaHubCurrentJobId = null;
let mangaHubAutoSyncRunning = false;
let mangaHubLastAutoSyncAt = null;

function mangaHubSafeUrl(raw, base) {
  try {
    const u = new URL(String(raw || ''), base || undefined);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    const h = u.hostname.toLowerCase();
    // Защита от SSRF: разрешаем любые публичные сайты манги (включая manga-shi.org, yamiko.me, mangahub.ru и др.)
    if (
      h === 'localhost' ||
      h === '0.0.0.0' ||
      h === '::1' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
    ) {
      return null;
    }
    u.hash = '';
    return u.toString();
  } catch (_) { return null; }
}

function mangaHubSafeAssetUrl(raw, base) {
  try {
    const u = new URL(String(raw || ''), base || undefined);
    if (!['https:', 'http:'].includes(u.protocol)) return '';
    if (u.username || u.password) return '';
    return u.toString();
  } catch (_) { return ''; }
}

function mangaHubNormalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function mangaHubNormalizeKey(value) {
  return mangaHubNormalizeText(value).toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function mangaHubDetectSourceName(rawUrl, fallback = '') {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes('yamiko')) return 'Yamiko';
    if (host.includes('mangahub')) return 'MangaHub';
    if (host.includes('mangashi') || host.includes('manga-shi')) return 'MangaShi';
    if (host.includes('mangabuff')) return 'MangaBuff';
    return fallback || host;
  } catch (_) {
    return fallback || 'Источник';
  }
}

function mangaHubGetMangaPathPrefix(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const pm = u.pathname.match(/^(\/(?:manga|title|comics|manhwa)\/[^/]+)/i);
    if (pm) return `${u.origin}${pm[1]}`.toLowerCase();
  } catch (_) {}
  return '';
}

function mangaHubIsSameMangaChapterUrl(candidateUrl, currentMangaOrChapterUrl) {
  if (!candidateUrl || !currentMangaOrChapterUrl) return true;
  const expectedPrefix = mangaHubGetMangaPathPrefix(currentMangaOrChapterUrl);
  if (!expectedPrefix) return true;
  try {
    const cu = new URL(candidateUrl);
    const cleanCand = `${cu.origin}${cu.pathname}`.replace(/\/+$/, '').toLowerCase();
    // Ссылка на саму карточку манги (без сегмента главы после слага) не является главой
    if (cleanCand === expectedPrefix) return false;
    // Если ссылка ведёт в /manga/<другой-слаг> — это чужая манга из рекомендаций/обновлений!
    if (/\/(?:manga|title|comics|manhwa)\//i.test(cu.pathname)) {
      return cleanCand.startsWith(expectedPrefix + '/');
    }
    return true;
  } catch (_) {
    return false;
  }
}

function mangaHubLooksLikeChapter(label, href) {
  const s = `${label || ''} ${href || ''}`.toLowerCase();
  return /(?:глава|главы|гл\.?|glava|том|chapter|chap\.?|ch\.?|episode|эпизод)\s*[-№#:._/]?\s*\d+(?:[.,]\d+)?/i.test(s)
    || /\/(?:chapter|chapters|ch|glava|read|reader|episode)[\/_-]/i.test(href || '')
    || /\/(?:manga|title|comics|manhwa)\/[^/]+\/\d+(?:[.,]\d+)?\/\d+(?:[.,]\d+)?(?:\/|[?#]|$)/i.test(href || '');
}

async function mangaHubFetchHtml(rawUrl, referer = '', options = {}) {
  const initialSafe = mangaHubSafeUrl(rawUrl);
  if (!initialSafe) throw new Error('Источник не входит в список разрешённых доменов (mangashi.org, mangahub.ru, yamiko.me)');

  const proxyPriority = Number(options.priority ?? 10);
  let lastStatus = 0;
  let lastErrMsg = '';
  let lastUrl = initialSafe;

  for (let attempt = 0; attempt < 4; attempt++) {
    let current = initialSafe;
    const host = await acquireHostHtmlSlot(current);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      let response = null;
      for (let redirect = 0; redirect <= 4; redirect++) {
        const originRef = referer || `${new URL(current).origin}/`;
        response = await fetch(current, {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
            'Referer': originRef,
          },
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          const next = mangaHubSafeUrl(location, current);
          if (!next) throw new Error('Перенаправление на посторонний домен заблокировано');
          current = next;
          continue;
        }
        break;
      }
      lastUrl = current;

      if (response && (response.status === 429 || response.status === 503)) {
        lastStatus = response.status;
        const waitMs = noteHostRateLimit429(host, response.headers.get('retry-after'), attempt);
        console.warn(`[RateLimit ${response.status}] ${host}: пауза ${Math.round(waitMs / 1000)}с (попытка ${attempt + 1}/3)`);
        if (attempt < 3) {
          clearTimeout(timer);
          await ymSleep(waitMs);
          continue;
        }
      }

      if (response && [403, 520, 521, 522, 523, 524, 525].includes(response.status)) {
        lastStatus = response.status;
        lastErrMsg = `Защита источника HTTP ${response.status}`;
        break;
      }

      if (response && (response.status === 404 || response.status === 410)) {
        const notFoundErr = new Error(`Источник ответил HTTP ${response.status}`);
        notFoundErr.noProxyFallback = true;
        throw notFoundErr;
      }
      if (!response || !response.ok) throw new Error(`Источник ответил HTTP ${response ? response.status : 'ошибка'}`);
      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
        throw new Error('Источник не вернул HTML-страницу');
      }
      const html = await response.text();
      if (html.length > 6 * 1024 * 1024) throw new Error('Страница слишком большая для сканирования');
      if (isCloudflareOrAntiBotHtml(html)) {
        lastStatus = 403;
        lastErrMsg = 'Обнаружена защита Cloudflare/антибот';
        break;
      }
      return { html, url: current };
    } catch (err) {
      if (err && err.noProxyFallback) throw err;
      lastErrMsg = err.message || String(err);
      if (/посторонний домен|слишком большая/i.test(lastErrMsg)) {
        throw err;
      }
      if (attempt < 2) {
        clearTimeout(timer);
        await ymSleep(1000);
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (BROWSER_PROXY_URL) {
    console.warn(`[BrowserProxy Fallback][LinkBot P=${proxyPriority}] mangaHubFetchHtml -> ${lastUrl} (${lastErrMsg || 'HTTP ' + lastStatus})`);
    const proxied = await fetchHtmlViaBrowserProxy(lastUrl, { scroll: Boolean(options.scroll), priority: proxyPriority });
    if (proxied && proxied.html) {
      return { html: proxied.html, url: proxied.url || lastUrl, viaBrowserProxy: true };
    }
  }
  throw new Error(lastErrMsg || `Источник ответил HTTP ${lastStatus || 429}`);
}

function mangaHubParseStatus(text) {
  const s = String(text || '');
  if (/заверш[её]н|закончен|completed|finished|полностью\s+заверш/i.test(s)) return 'Завершён';
  if (/заморож|приостанов|hiatus|frozen|на\s+паузе/i.test(s)) return 'Заморожен';
  if (/анонс|announced/i.test(s)) return 'Анонс';
  if (/продолжается|выпускается/i.test(s)) return 'Продолжается';
  if (/онгоинг|ongoing|в\s+процессе/i.test(s)) return 'Онгоинг';
  return 'Онгоинг';
}

function mangaHubIsCompletedStatus(status) {
  return /заверш[её]н|закончен|completed|finished/i.test(String(status || ''));
}

function mangaHubDetectMediaType(text, tagsAndGenres = []) {
  const combined = `${String(text || '')} ${(Array.isArray(tagsAndGenres) ? tagsAndGenres.join(' ') : '')}`.toLowerCase();
  if (/маньхуа|manhua|китайск/i.test(combined)) return 'Маньхуа';
  if (/вебтун|webtoon|руманга/i.test(combined)) return 'Вебтун';
  if (/манхва|manhwa|корейск/i.test(combined)) return 'Манхва';
  if (/манга|manga|японск/i.test(combined)) return 'Манга';
  return 'Манхва';
}

function mangaHubExtractYear(text) {
  const s = String(text || '');
  const labeled = s.match(/(?:год(?:\s+выпуска|\s+релиза)?|выпуск|релиз|year|released)\s*[:\-–—]?\s*(19[7-9]\d|20[0-3]\d)/i);
  if (labeled) return labeled[1];
  const bare = s.match(/\b(19[89]\d|20[0-2]\d)\b/);
  return bare ? bare[1] : '';
}

function mangaHubExtractMangaFromPage(html, pageUrl, sourceName) {
  const $ = cheerio.load(html);
  const rawTitle = mangaHubNormalizeText(
    $('h1').first().text()
    || $('meta[property="og:title"]').attr('content')
    || $('title').first().text()
  );
  const title = rawTitle
    .replace(/\s*[|—–-].*(ямико|yamiko|мангахаб|mangahub|mangashi|manga-shi|мангаши|mangabuff|мангабафф|читать манхву|читать мангу|онлайн).*$/i, '')
    .trim();
  if (!title || title.length < 2) return null;

  // Точная вертикальная обложка (исключая og:image промо-баннер Ямико)
  const cover = ymExtractBestCoverFromDom($, html, pageUrl, title);

  // Точные Жанры и Теги (с поддержкой раздела «Жанры и теги» и JSON-гидратации); описание не подгружается
  const embedded = ymExtractEmbeddedJsonMeta(html, pageUrl);
  const description = '';
  const domGT = ymExtractGenresAndTagsFromDom($);
  const genres = domGT.genres.length > 0 ? domGT.genres : embedded.genres;
  const tags = domGT.tags.length > 0 ? domGT.tags : embedded.tags;

  if (tags.length === 0 && genres.length > 0) {
    genres.forEach(g => { if (!tags.includes(g)) tags.push(g); });
  }
  if (genres.length === 0 && tags.length > 0) {
    tags.slice(0, 8).forEach(t => { if (!genres.includes(t)) genres.push(t); });
  }

  let author = mangaHubNormalizeText(
    $('[class*="author"] a, [class*="author"], [itemprop="author"], a[href*="/author"], a[href*="/creator"], a[href*="/person"]').first().text()
  );
  author = author.replace(/^(?:автор|создатели|художник|author)\s*[:\-–—]?\s*/i, '').trim();

  const metaText = mangaHubNormalizeText(
    $('[class*="info"], [class*="meta"], [class*="detail"], [class*="stats"], aside, dl, table').text()
  ).slice(0, 4000) || mangaHubNormalizeText($('body').text()).slice(0, 4500);

  if (!author) {
    const authMatch = metaText.match(/(?:создатели|автор|author)\s*[:\-–—]?\s*([A-Za-zА-Яа-яЁё0-9 ._-]{2,55}?)(?:\s+(?:издатель|общее|возраст|жанры|статус|год|$))/i);
    if (authMatch) author = authMatch[1].trim();
  }

  const releaseYear = embedded.year || mangaHubExtractYear(metaText);
  const status = mangaHubParseStatus(metaText);
  const mediaType = mangaHubDetectMediaType(metaText, [...genres, ...tags]);

  const chapterMap = new Map();
  $('a[href]').each((_, el) => {
    const label = mangaHubNormalizeText($(el).text());
    const href = mangaHubSafeUrl($(el).attr('href'), pageUrl);
    if (!href || !mangaHubLooksLikeChapter(label, href)) return;
    if (!mangaHubIsSameMangaChapterUrl(href, pageUrl)) return;

    const isFirstChapterBtn = /читать с (первой|1-?й) главы|начать чтение|^читать$/i.test(label);
    if (ymIsServiceChapterLinkText(label) && !isFirstChapterBtn) return;

    const labelNumber = label.match(/(?:глава|гл\.?|glava|chapter|chap\.?|ch\.?|episode|эпизод)[\s_\-/№#:]*(\d+(?:[.,]\d+)?)/i)
      || label.match(/(?:^|\s)(\d+(?:[.,]\d+)?)\s*(?:глава|гл\.?)(?:\s|$)/i);
    const slugNumber = href.match(/(?:chapter|chapters|chap|ch|glava|episode|read)[-_/](\d+(?:[.,]\d+)?)(?:[/?#-]|$)/i)
      || href.match(/\/(?:manga|title|comics|manhwa)\/[^/]+\/\d+(?:[.,]\d+)?\/(\d+(?:[.,]\d+)?)(?:\/|[?#]|$)/i)
      || href.match(/[?&](?:chapter|ch|glava|episode|id)=(\d+(?:[.,]\d+)?)(?:&|$)/i);
    const isYamikoHost = /yamiko\.me/i.test(pageUrl);
    let chapterNumber = null;
    if (isFirstChapterBtn) {
      chapterNumber = 1;
    } else if (labelNumber) {
      chapterNumber = Number(labelNumber[1].replace(',', '.'));
    } else if (slugNumber && !isYamikoHost) {
      chapterNumber = Number(slugNumber[1].replace(',', '.'));
    }

    const chapterTitle = (label && label.length <= 120)
      ? label
      : (chapterNumber !== null ? `Глава ${chapterNumber}` : 'Глава');
    const key = chapterNumber !== null && Number.isFinite(chapterNumber) ? `n:${chapterNumber}` : href;
    if (!chapterMap.has(key)) {
      chapterMap.set(key, { chapter: chapterTitle, chapterNumber, chapterUrl: href });
    }
  });

  // Добираем главы из встроенного JSON (Next.js / SPA)
  for (const jch of ymExtractChaptersFromEmbeddedJson(html, pageUrl)) {
    const k = `n:${jch.chapterNumber}`;
    if (!chapterMap.has(k)) {
      chapterMap.set(k, {
        chapter: jch.chapter,
        chapterNumber: jch.chapterNumber,
        chapterUrl: jch.chapterUrl,
      });
    }
  }

  const chapters = Array.from(chapterMap.values()).sort((a, b) => {
    if (a.chapterNumber == null && b.chapterNumber == null) return a.chapter.localeCompare(b.chapter, 'ru');
    if (a.chapterNumber == null) return 1;
    if (b.chapterNumber == null) return -1;
    return a.chapterNumber - b.chapterNumber;
  });

  const highestChapter = chapters.reduce((max, ch) => ch.chapterNumber == null ? max : Math.max(max, ch.chapterNumber), 0);
  const realChaptersCount = Math.max(chapters.length, highestChapter > 0 ? Math.ceil(highestChapter) : 0);

  // Точный счётчик глав из <title> / og:title (например на Yamiko: «5 глав | Ямико»)
  const pageTitleText = mangaHubNormalizeText($('title').first().text() || $('meta[property="og:title"]').attr('content') || '');
  const titleChapMatch = pageTitleText.match(/(?:^|[,\s—–|-])(\d{1,5})\s*глав(?:а|ы)?(?:\s|[|,—–-]|$)/i);
  const titleChaptersCount = titleChapMatch ? Number(titleChapMatch[1]) : 0;

  // Проверяем, есть ли на странице пагинация списка глав
  let hasChapterPagination = false;
  $('a[href]').each((_, el) => {
    const h = String($(el).attr('href') || '');
    if (/(?:[?&]page=\d+|\/page\/\d+)/i.test(h)) hasChapterPagination = true;
  });

  // Из metaText берём ТОЛЬКО явную метку «Общее количество глав: N» (не цепляем просмотры 3862, рейтинг 18+ и соседние карточки 123)
  const strictMetaMatch = metaText.match(/(?:общее количество глав|всего глав|количество глав)\s*[:\-–—]?\s*(\d{1,5})/i);
  const strictMetaCount = strictMetaMatch ? Number(strictMetaMatch[1]) : 0;

  let totalChapters = realChaptersCount;
  if (titleChaptersCount > 0 && titleChaptersCount <= 5000) {
    totalChapters = Math.max(realChaptersCount, titleChaptersCount);
  } else if (realChaptersCount > 0 && realChaptersCount < 25 && !hasChapterPagination) {
    // Все главы манги уже выведены на странице (пагинации нет) — доверяем реальному списку!
    totalChapters = realChaptersCount;
  } else {
    const extraCount = strictMetaCount > 0
      ? strictMetaCount
      : (embedded.totalChapters > 0 && embedded.totalChapters <= 5000 ? embedded.totalChapters : 0);
    totalChapters = Math.max(realChaptersCount, extraCount);
  }

  return {
    title,
    totalChapters,
    status,
    mediaType,
    releaseYear,
    author: author || sourceName || mangaHubDetectSourceName(pageUrl),
    cover: cover || '',
    description,
    genres,
    tags,
    source: sourceName || mangaHubDetectSourceName(pageUrl),
    sourceUrl: pageUrl,
    url: pageUrl,
    chapters,
  };
}

async function mangaHubExpandChapterList(item, options = {}) {
  if (!item) return item;
  if (!Array.isArray(item.chapters)) item.chapters = [];
  const host = (() => { try { return new URL(item.sourceUrl).hostname.toLowerCase(); } catch (_) { return ''; } })();
  if (!host) return item;

  const knownTotal = Number(item.totalChapters) || 0;
  const target = Math.min(2000, knownTotal > 0 ? Math.max(item.chapters.length, knownTotal) : 1000);
  const maxPages = Math.max(1, Math.min(400, Number(options.maxChapterPages) || 60));

  const byKey = new Map();
  const addChapter = (ch) => {
    if (!ch || !ch.chapterUrl) return false;
    const key = (ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber)))
      ? `n:${Number(ch.chapterNumber)}`
      : ch.chapterUrl;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, ch);
      return true;
    }
    if (prev.chapterNumber == null && ch.chapterNumber != null) {
      byKey.set(key, ch);
    }
    return false;
  };

  item.chapters.forEach(addChapter);

  // Проверить вкладку/страницу со списком глав и сортировку по возрастанию (1 -> N)
  const extraListUrls = [];
  const apiJsonUrls = [];
  try {
    const u = new URL(item.sourceUrl);
    if (host.includes('mangahub')) {
      const slug = u.pathname.replace(/^\/title\//i, '').replace(/\/+$/, '');
      if (slug && !slug.includes('/')) {
        extraListUrls.push(`${u.origin}/chapters/${slug}`);
      }
    } else if (host.includes('yamiko')) {
      const slug = u.pathname.replace(/^\/manga\//i, '').replace(/\/+$/, '');
      const numIdM = slug.match(/^(\d+)(?:-|$)/);
      const numId = numIdM ? numIdM[1] : '';
      extraListUrls.push(`${u.origin}${u.pathname}?sort=asc`, `${u.origin}${u.pathname}?tab=chapters&sort=asc`);
      if (numId) {
        apiJsonUrls.push(
          `${u.origin}/api/manga/${numId}/chapters`,
          `${u.origin}/api/v1/manga/${numId}/chapters`,
          `${u.origin}/api/chapters?manga_id=${numId}&sort=asc`
        );
      }
      if (slug) {
        apiJsonUrls.push(`${u.origin}/api/manga/${slug}/chapters`);
      }
    }
  } catch (_) {}

  for (const listUrl of extraListUrls) {
    if (knownTotal > 0 && byKey.size >= knownTotal) break;
    try {
      const fetched = await mangaHubFetchHtml(listUrl, item.sourceUrl);
      const parsed = mangaHubExtractMangaFromPage(fetched.html, fetched.url, item.source);
      (parsed?.chapters || []).forEach(addChapter);
    } catch (_) {}
  }

  for (const apiUrl of apiJsonUrls) {
    if (knownTotal > 0 && byKey.size >= knownTotal) break;
    try {
      const r = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Referer': item.sourceUrl,
        },
      });
      if (!r.ok) continue;
      const txt = await r.text();
      if (!txt || txt.trim().startsWith('<')) continue;
      const extracted = ymExtractChaptersFromEmbeddedJson(`{"chapters":${txt}}`, item.sourceUrl);
      extracted.forEach(addChapter);
    } catch (_) {}
  }

  // Если всё ещё не все главы, обходим соседние ссылки на главы (пагинация/цепочка глав)
  const visited = new Set();
  const pending = Array.from(byKey.values()).map(x => x.chapterUrl);
  let pagesRead = 0;

  while (pending.length && pagesRead < maxPages && byKey.size < target) {
    const url = pending.shift();
    if (!url || visited.has(url)) continue;
    visited.add(url);
    try {
      const page = await mangaHubFetchHtml(url, item.sourceUrl);
      const nearby = mangaHubExtractMangaFromPage(page.html, page.url, item.source);
      pagesRead++;
      for (const ch of (nearby?.chapters || [])) {
        const added = addChapter(ch);
        if (added && !visited.has(ch.chapterUrl)) {
          pending.push(ch.chapterUrl);
        }
      }
    } catch (_) {}
    if (pending.length && byKey.size < target) {
      await new Promise(resolve => setTimeout(resolve, 160));
    }
  }

  item.chapters = Array.from(byKey.values()).sort((a, b) => {
    if (a.chapterNumber == null && b.chapterNumber == null) return a.chapter.localeCompare(b.chapter, 'ru');
    if (a.chapterNumber == null) return 1;
    if (b.chapterNumber == null) return -1;
    return a.chapterNumber - b.chapterNumber;
  });
  item.totalChapters = Math.max(Number(item.totalChapters || 0), item.chapters.length);
  return item;
}

// Извлечение реальных URL страниц главы для mangashi.org, mangahub.ru, yamiko.me
async function mangaHubExtractChapterPageImages(chapterUrl, excludeCoverUrl = '', prefetched = null, options = {}) {
  const proxyPriority = Number(options.priority ?? 10);
  let html = '';
  let finalUrl = chapterUrl;
  let fetchFailed = false;
  try {
    const resObj = (prefetched && prefetched.html)
      ? { html: prefetched.html, url: prefetched.finalUrl || chapterUrl }
      : await mangaHubFetchHtml(chapterUrl, chapterUrl, { priority: proxyPriority });
    html = resObj.html || '';
    finalUrl = resObj.url || chapterUrl;
  } catch (fetchErr) {
    fetchFailed = true;
    if (!BROWSER_PROXY_URL) throw fetchErr;
    console.warn(`[BrowserProxy Fallback][LinkBot] Прямой fetch главы не удался (${fetchErr.message || fetchErr}) -> пробуем Playwright: ${chapterUrl}`);
  }
  const $ = cheerio.load(html);

  const excludedNoQuery = new Set();
  const addExclude = (raw) => {
    const abs = ymToAbsUrl(finalUrl, raw);
    if (abs) excludedNoQuery.add(ymStripQuery(abs).toLowerCase());
  };
  if (excludeCoverUrl) addExclude(excludeCoverUrl);
  addExclude($('meta[property="og:image"]').attr('content'));
  addExclude($('meta[property="og:image:secure_url"]').attr('content'));
  addExclude($('meta[name="twitter:image"]').attr('content'));
  addExclude($('meta[property="twitter:image"]').attr('content'));
  addExclude($('link[rel="image_src"]').attr('href'));

  const candidateSet = new Set();

  const shouldSkipUrl = (abs) => {
    if (!abs) return true;
    const noQ = ymStripQuery(abs).toLowerCase();
    if (excludedNoQuery.has(noQ)) return true;
    if (ymIsNonPageAssetUrl(abs)) return true;
    return false;
  };

  // 1. Изображения внутри <body> (исключая <head> с og:image)
  const readerImgs = $(
    'body [class*="reader"] img, body [class*="chapter"] img, body [class*="page"] img, body [id*="reader"] img, body main img, body article img'
  );
  const scanImgNodes = readerImgs.length >= 2 ? readerImgs : $('body img');
  scanImgNodes.each((_, el) => {
    const cls = String($(el).attr('class') || '').toLowerCase();
    const alt = String($(el).attr('alt') || '').toLowerCase();
    if (/cover|poster|avatar|logo|icon|thumb|emoji|banner|promo|share|card/.test(`${cls} ${alt}`)) return;
    const attribs = el && el.attribs ? el.attribs : {};
    for (const [attrName, attrVal] of Object.entries(attribs)) {
      if (!attrVal) continue;
      if (attrName === 'src' || attrName === 'srcset' || attrName.startsWith('data-')) {
        ymCollectUrlsFromAnyValue(attrVal, finalUrl, candidateSet);
      }
    }
  });

  // 2. Data-атрибуты с JSON-массивами страниц внутри <body>
  $('body [data-pages], body [data-images], body [data-scans], body [data-chapter-pages], body [data-src], body [data-url], body [data-original]').each((_, el) => {
    const attribs = el && el.attribs ? el.attribs : {};
    for (const [attrName, attrVal] of Object.entries(attribs)) {
      if (!attrVal) continue;
      if (attrName.startsWith('data-')) {
        ymCollectUrlsFromAnyValue(attrVal, finalUrl, candidateSet);
      }
    }
  });

  // 3. Picture / source внутри <body>
  $('body picture source').each((_, el) => {
    ymCollectUrlsFromAnyValue($(el).attr('srcset') || $(el).attr('data-srcset') || '', finalUrl, candidateSet);
  });

  // 4. ВСЕГДА сканируем JSON/script внутри <body> (без <head>), чтобы собрать ВСЕ страницы (30+), а не только первые 2 <img> из SSR
  const bodyOnlyHtml = html.replace(/<head[\s\S]*?<\/head>/gi, '');
  ymCollectUrlsFromAnyValue(bodyOnlyHtml, finalUrl, candidateSet);

  // 5. Дополнительно ищем относительные пути картинок в JSON-массивах "pages"/"images"/"scans" (например "uploads/..." без ведущего "/")
  const normBody = bodyOnlyHtml.replace(/\\\\\//g, '/').replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
  const arrBlocks = normBody.match(/"(?:pages|images|scans|chapter_pages|slides)"\s*:\s*\[[^\]]{10,180000}\]/gi) || [];
  for (const blk of arrBlocks) {
    const relRe = /"([^"\s<>\\]{4,260}\.(?:jpe?g|png|webp|avif)(?:\?[^"\s<>\\]*)?)"/gi;
    let rm;
    while ((rm = relRe.exec(blk)) !== null) {
      const token = rm[1];
      const abs = ymToAbsUrl(finalUrl, token.startsWith('http') || token.startsWith('/') ? token : ('/' + token));
      if (abs) candidateSet.add(abs);
    }
  }

  const images = [];
  for (const abs of candidateSet) {
    if (!shouldSkipUrl(abs) && !images.includes(abs)) {
      images.push(abs);
    }
  }
  let sorted = ymSortChapterPageUrls(ymFilterDominantPagePrefix(images));

  // Если сайт защищён Cloudflare/SPA (прямой запрос упал или найдено <= 2 стр.), автоматически идём через Browser Proxy (приоритет для ботов по ссылкам!)
  if ((fetchFailed || sorted.length <= 2) && BROWSER_PROXY_URL) {
    try {
      console.warn(`[BrowserProxy Fallback][LinkBot P=${proxyPriority}] extractChapterPages -> ${chapterUrl} (обычно найдено: ${sorted.length})`);
      const proxied = await extractChapterPagesViaBrowserProxy(chapterUrl, { priority: proxyPriority });
      if (proxied && Array.isArray(proxied.pages) && proxied.pages.length > sorted.length) {
        const filtered = proxied.pages.filter((u) => !shouldSkipUrl(u));
        if (filtered.length > sorted.length) {
          sorted = ymSortChapterPageUrls(ymFilterDominantPagePrefix(filtered));
        }
      }
    } catch (pxErr) {
      console.warn(`[BrowserProxy Fallback][LinkBot] ошибка Playwright на ${chapterUrl}:`, pxErr.message || pxErr);
      if (fetchFailed && !sorted.length) throw pxErr;
    }
  }
  return sorted;
}

// Зеркалирование обложки или страницы в Telegram (через общую функцию ymMirrorImage)
async function mangaHubMirrorImageToTelegram(imageUrl, fileTag, referer, isCover = false, botSlot = null) {
  if (!imageUrl) return '';
  if (imageUrl.startsWith('/api/proxy-image') || imageUrl.startsWith('/uploads/')) return imageUrl;
  return ymMirrorImage(imageUrl, fileTag, referer || 'https://yamiko.me/', {
    asDocument: !isCover,
    forceJpgFile: !isCover,
    botSlot,
  });
}

// Извлечение карточек тайтлов прямо со страницы каталога (быстро: обложка + название + кол-во глав + статус + ссылка)
const MANGA_HUB_BAD_CATALOG_TITLES = new Set([
  'фильтр', 'фильтры', 'сортировка', 'каталог', 'поиск', 'жанры', 'теги',
  'главная', 'войти', 'регистрация', 'читать', 'далее', 'назад', 'все',
  'меню', 'профиль', 'новинки', 'популярное', 'обновления', 'статус',
  'тип', 'год', 'возраст', 'перевод', 'закладки', 'история', 'манга',
  'манхва', 'маньхуа', 'вебтун', 'комиксы', 'топ', 'рейтинг', 'случайная',
  'сбросить', 'применить', 'показать', 'скрыть', 'подробнее', 'ещё', 'еще',
]);

function mangaHubIsBadCatalogTitle(rawTitle) {
  const s = mangaHubNormalizeText(rawTitle).toLowerCase();
  if (!s || s.length < 2 || s.length > 160) return true;
  if (MANGA_HUB_BAD_CATALOG_TITLES.has(s)) return true;
  if (/^(?:фильтр|сортир|страниц[аы]|глав[аы]?\s*\d+|том\s*\d+|все\s+главы|\d+\s*гл\.?)$/i.test(s)) return true;
  return false;
}

function mangaHubPickImgSrcFromEl($, $img, pageUrl) {
  if (!$img || !$img.length) return '';
  const attrs = ['data-src', 'data-original', 'data-lazy-src', 'data-srcset', 'srcset', 'src'];
  for (const attr of attrs) {
    const val = String($img.attr(attr) || '').trim();
    if (!val || val.startsWith('data:') || val.startsWith('blob:')) continue;
    let pick = val;
    if (attr.includes('srcset')) {
      const parts = val.split(',').map(x => x.trim().split(/\s+/)[0]).filter(Boolean);
      pick = parts[parts.length - 1] || parts[0] || '';
    }
    if (!pick) continue;
    const unwrapped = ymUnwrapNextImageUrl(pick, pageUrl);
    const abs = mangaHubSafeAssetUrl(unwrapped, pageUrl);
    if (abs && !ymIsPromoOrOgBannerUrl(abs)) return abs;
  }
  return '';
}

function mangaHubExtractCatalogFromEmbeddedJson(html, pageUrl, sourceName) {
  const results = [];
  if (!html || typeof html !== 'string') return results;
  const host = (() => { try { return new URL(pageUrl).hostname.toLowerCase(); } catch (_) { return ''; } })();
  const origin = (() => { try { return new URL(pageUrl).origin; } catch (_) { return ''; } })();
  if (!origin) return results;

  const normalized = html
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/\\\\\//g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u002F/gi, '/');

  const seen = new Set();
  const objRe = /\{[^{}]{25,900}\}/g;
  let m;
  let scanned = 0;
  while ((m = objRe.exec(normalized)) !== null && scanned < 4000) {
    scanned++;
    const chunk = m[0];
    if (!/"(?:slug|url|href)"\s*:/i.test(chunk)) continue;
    if (!/"(?:title|rus_name|russian|name_ru|name)"\s*:/i.test(chunk)) continue;

    const titleM = chunk.match(/"(?:rus_name|name_ru|russian|title|name)"\s*:\s*"([^"\\]{2,150})"/i);
    if (!titleM) continue;
    const title = ymDecodeJsonString(titleM[1]);
    if (mangaHubIsBadCatalogTitle(title)) continue;

    const urlM = chunk.match(/"(?:url|href|link)"\s*:\s*"([^"\\]{4,240})"/i);
    const slugM = chunk.match(/"slug"\s*:\s*"([a-zA-Z0-9_-]{2,120})"/i);
    let sourceUrl = '';
    if (urlM && /\/(?:manga|title|comics|manhwa)\/[^/]+/i.test(urlM[1])) {
      sourceUrl = mangaHubSafeUrl(urlM[1], pageUrl) || '';
    } else if (slugM) {
      const slug = slugM[1];
      if (/^(?:catalog|manga|title|filter|search|login|register|updates|popular|top)$/i.test(slug)) continue;
      if (host.includes('mangahub')) sourceUrl = `${origin}/title/${slug}`;
      else sourceUrl = `${origin}/manga/${slug}`;
    }
    if (!sourceUrl || seen.has(sourceUrl)) continue;

    const coverM = chunk.match(/"(?:cover|cover_url|coverUrl|poster|poster_url|posterUrl|vertical_cover|image_url|imageUrl|thumbnail)"\s*:\s*"((?:https?:\/\/|\/)[^"\\]+\.(?:jpe?g|png|webp)(?:\?[^"\\]*)?)"/i);
    const cover = coverM ? mangaHubSafeAssetUrl(ymUnwrapNextImageUrl(coverM[1], pageUrl), pageUrl) : '';

    const chM = chunk.match(/"(?:chapters_count|chaptersCount|total_chapters|totalChapters|last_chapter|lastChapter|chapters_num|count_chapters)"\s*:\s*"?(\d{1,5})"?/i);
    const totalChapters = chM ? Math.min(5000, Number(chM[1]) || 0) : 0;

    const stM = chunk.match(/"(?:status|status_name|manga_status|translate_status)"\s*:\s*"([^"\\]{2,40})"/i);
    const mangaStatus = stM ? mangaHubParseStatus(ymDecodeJsonString(stM[1])) : 'Онгоинг';

    seen.add(sourceUrl);
    results.push({
      sourceUrl,
      url: sourceUrl,
      sourceName: sourceName || mangaHubDetectSourceName(sourceUrl),
      title,
      cover: cover || '',
      totalChapters,
      mangaStatus,
      description: '',
      author: '',
      tags: [],
    });
  }
  return results;
}

function mangaHubExtractCatalogCards(html, pageUrl, sourceName) {
  const $ = cheerio.load(html);
  const host = (() => { try { return new URL(pageUrl).hostname.toLowerCase(); } catch (_) { return ''; } })();
  const byUrl = new Map();

  const isTitleUrl = (href) => {
    if (!href) return false;
    try {
      const u = new URL(href);
      const p = u.pathname.replace(/\/+$/, '');
      if (!p || p === '/') return false;
      if (/\.(?:jpg|jpeg|png|webp|gif|svg|css|js|xml|json)$/i.test(p)) return false;
      if (/\/(chapter|chapters|read|reader|genre|genres|tag|tags|author|authors|user|users|profile|login|register|search|news|forum|comments|bookmark|catalog|explore|updates|popular|top|about|terms|privacy|filter|filters|collections|teams)$/i.test(p)) return false;
      if (host.includes('mangahub')) return /^\/title\/[^/]+$/i.test(p);
      if (host.includes('yamiko')) return /^\/manga\/[^/]+$/i.test(p);
      if (host.includes('mangashi')) return /^\/(manga|title|comics|manhwa)\/[^/]+$/i.test(p);
      return /^\/(manga|title|comics|manhwa)\/[^/]+$/i.test(p);
    } catch (_) { return false; }
  };

  // Сначала подгружаем карточки из встроенного JSON (Next.js / SPA) — там часто есть и обложка, и точное число глав
  for (const jCard of mangaHubExtractCatalogFromEmbeddedJson(html, pageUrl, sourceName)) {
    byUrl.set(jCard.sourceUrl, jCard);
  }

  // Находим самый тесный контейнер ОДНОЙ карточки манги (строго ровно 1 уникальный URL тайтла внутри!)
  const findTightCardScope = ($a, targetHref) => {
    let best = $a;
    let cur = $a.parent();
    for (let depth = 0; depth < 4 && cur && cur.length; depth++) {
      const tag = (cur[0]?.tagName || '').toLowerCase();
      if (['body', 'html', 'main', 'section', 'header', 'footer', 'nav', 'aside', 'form'].includes(tag)) break;
      const cls = String(cur.attr('class') || '').toLowerCase();
      if (/(?:sidebar|filter|filters|navbar|header|footer|catalog-grid|manga-list|items-list|grid-cols)/i.test(cls)) break;

      const uniqueTitles = new Set();
      cur.find('a[href]').each((_, aNode) => {
        const h = mangaHubSafeUrl($(aNode).attr('href'), pageUrl);
        if (h && isTitleUrl(h)) uniqueTitles.add(h);
      });
      if (uniqueTitles.size !== 1 || !uniqueTitles.has(targetHref)) break;

      const txtLen = mangaHubNormalizeText(cur.text()).length;
      if (txtLen > 900) break;

      best = cur;
      if (['article', 'li'].includes(tag) || /(?:^|\s|-|_)(?:card|tile|comic-grid-item|manga-card|title-card|book-card)(?:$|\s|-|_)/i.test(cls)) {
        break;
      }
      cur = cur.parent();
    }
    return best;
  };

  $('a[href]').each((_, el) => {
    const $a = $(el);
    // Игнорируем ссылки в шапке, подвале, фильтрах и сайдбаре
    if ($a.closest('header, nav, footer, aside, [class*="filter"], [class*="sidebar"]').length > 0) return;

    const href = mangaHubSafeUrl($a.attr('href'), pageUrl);
    if (!isTitleUrl(href)) return;

    const $scope = findTightCardScope($a, href);

    // Извлекаем название строго из этой карточки
    const titleCandidates = [];
    $scope.find('h1, h2, h3, h4, [class*="title"], [class*="name"]').each((__, tEl) => {
      if ($(tEl).closest('[class*="filter"], [class*="badge"], [class*="status"]').length > 0) return;
      const t = mangaHubNormalizeText($(tEl).text());
      if (t) titleCandidates.push(t);
    });
    if ($a.attr('title')) titleCandidates.push(mangaHubNormalizeText($a.attr('title')));
    const $img = $scope.find('img').first();
    if ($img.attr('alt')) titleCandidates.push(mangaHubNormalizeText($img.attr('alt')));
    titleCandidates.push(mangaHubNormalizeText($a.text()));

    let title = '';
    for (const cand of titleCandidates) {
      const cleaned = cand
        .replace(/\s*(?:глав[аы]?|гл\.?|ch\.?)\s*\d+.*$/i, '')
        .replace(/^(?:онгоинг|заверш[её]н|заморожен|анонс|манга|манхва|маньхуа)\s+/i, '')
        .trim();
      if (!mangaHubIsBadCatalogTitle(cleaned)) {
        title = cleaned;
        break;
      }
    }
    if (!title) return;

    let cover = mangaHubPickImgSrcFromEl($, $img, pageUrl);
    if (!cover) {
      const bgNode = $scope.find('[style*="background-image"]').first();
      const bgStyle = String(bgNode.attr('style') || '');
      const bgM = bgStyle.match(/background-image\s*:\s*url\(['"]?([^'")]+)['"]?\)/i);
      if (bgM && bgM[1]) {
        const absBg = mangaHubSafeAssetUrl(ymUnwrapNextImageUrl(bgM[1], pageUrl), pageUrl);
        if (absBg && !ymIsPromoOrOgBannerUrl(absBg)) cover = absBg;
      }
    }

    const cardText = mangaHubNormalizeText($scope.text());
    const chapMatch = cardText.match(/(\d{1,5})\s*(?:глав(?:а|ы)?|гл\.?|ch(?:apters?)?)/i)
      || cardText.match(/(?:глав(?:а|ы)?|гл\.?|chapter|ch\.?)\s*[:№#.-]?\s*(\d{1,5})/i);
    const totalChapters = chapMatch ? Math.min(5000, Number(chapMatch[1]) || 0) : 0;
    const status = /заверш[её]н|completed|заморож|продолжается|онгоинг|ongoing|анонс/i.test(cardText)
      ? mangaHubParseStatus(cardText)
      : 'Онгоинг';

    const prev = byUrl.get(href);
    if (!prev) {
      byUrl.set(href, {
        sourceUrl: href,
        url: href,
        sourceName: sourceName || mangaHubDetectSourceName(href),
        title,
        cover: cover || '',
        totalChapters,
        mangaStatus: status,
        description: '',
        author: '',
        tags: [],
      });
    } else {
      byUrl.set(href, {
        ...prev,
        title: mangaHubIsBadCatalogTitle(prev.title) ? title : prev.title,
        cover: prev.cover || cover || '',
        totalChapters: Math.max(Number(prev.totalChapters || 0), totalChapters),
        mangaStatus: (prev.mangaStatus && prev.mangaStatus !== 'Онгоинг') ? prev.mangaStatus : status,
      });
    }
  });

  // Защита от склейки: если >4 карточек имеют одинаковое название или одинаковую обложку — отбрасываем дубликаты-заглушки
  const titleCounts = new Map();
  for (const c of byUrl.values()) {
    const tk = mangaHubNormalizeKey(c.title);
    titleCounts.set(tk, (titleCounts.get(tk) || 0) + 1);
  }
  return Array.from(byUrl.values()).filter(c => {
    if (mangaHubIsBadCatalogTitle(c.title)) return false;
    const tk = mangaHubNormalizeKey(c.title);
    if ((titleCounts.get(tk) || 0) > 4) return false;
    return true;
  });
}

async function mangaHubEnrichCatalogCards(cards, maxToEnrich = 24) {
  const targets = (Array.isArray(cards) ? cards : [])
    .filter(c => c && c.sourceUrl && (!c.totalChapters || Number(c.totalChapters) <= 0 || !c.cover))
    .slice(0, maxToEnrich);
  if (!targets.length) return;

  let cursor = 0;
  const workerCount = Math.min(6, targets.length);
  const runWorker = async () => {
    while (cursor < targets.length) {
      const card = targets[cursor++];
      try {
        const fetched = await mangaHubFetchHtml(card.sourceUrl);
        const parsed = mangaHubExtractMangaFromPage(fetched.html, fetched.url, card.sourceName);
        if (parsed) {
          if (parsed.title && !mangaHubIsBadCatalogTitle(parsed.title) && mangaHubIsBadCatalogTitle(card.title)) {
            card.title = parsed.title;
          }
          if (parsed.cover && !card.cover) card.cover = parsed.cover;
          const exactCh = Math.max(
            Number(parsed.totalChapters || 0) <= 5000 ? Number(parsed.totalChapters || 0) : 0,
            Array.isArray(parsed.chapters) ? parsed.chapters.length : 0
          );
          if (exactCh > 0) card.totalChapters = Math.max(Number(card.totalChapters || 0), exactCh);
          if (parsed.status) card.mangaStatus = parsed.status;
          if (parsed.author) card.author = parsed.author;
          await mangaHubUpsertCatalogCard(card).catch(() => {});
        }
      } catch (_) {}
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

function mangaHubCandidateLinks(html, pageUrl, query = '') {
  const cards = mangaHubExtractCatalogCards(html, pageUrl, mangaHubDetectSourceName(pageUrl));
  const queryKey = mangaHubNormalizeKey(query);
  const filtered = queryKey
    ? cards.filter(c => {
        const k = mangaHubNormalizeKey(c.title);
        return k.includes(queryKey) || queryKey.includes(k);
      })
    : cards;
  return filtered.map(c => ({ url: c.sourceUrl, label: c.title, cover: c.cover, totalChapters: c.totalChapters, mangaStatus: c.mangaStatus })).slice(0, 60);
}

function mangaHubCatalogPageUrlsForSource(sourceKey, pageNum = 1, query = '', customUrl = '') {
  const p = Math.max(1, Number(pageNum) || 1);
  const qEnc = query ? encodeURIComponent(query) : '';
  const key = String(sourceKey || '').toLowerCase();
  if (key.includes('yamiko')) {
    if (qEnc) return [`https://yamiko.me/catalog?search=${qEnc}&page=${p}`, `https://yamiko.me/catalog?page=${p}`];
    return [`https://yamiko.me/catalog?page=${p}`, `https://yamiko.me/manga?page=${p}`];
  }
  if (key.includes('mangahub')) {
    if (qEnc) return [`https://mangahub.ru/search?query=${qEnc}`, `https://mangahub.ru/explore?page=${p}`];
    return [`https://mangahub.ru/explore?page=${p}`, p === 1 ? 'https://mangahub.ru/updates' : `https://mangahub.ru/explore?page=${p}`];
  }
  if (key.includes('mangashi')) {
    if (qEnc) return [`https://mangashi.org/search?q=${qEnc}`, `https://mangashi.org/manga?page=${p}`];
    return [`https://mangashi.org/manga?page=${p}`, `https://mangashi.org/catalog?page=${p}`, p === 1 ? 'https://mangashi.org/' : `https://mangashi.org/manga?page=${p}`];
  }
  if (key.includes('mangabuff')) {
    if (qEnc) return [`https://mangabuff.ru/search?q=${qEnc}`, `https://mangabuff.ru/manga?page=${p}`];
    return [`https://mangabuff.ru/manga?page=${p}`, p === 1 ? 'https://mangabuff.ru/manga' : `https://mangabuff.ru/manga?page=${p}`];
  }
  if (customUrl) {
    const safe = mangaHubSafeUrl(customUrl);
    if (safe) {
      try {
        const u = new URL(safe);
        const list = [];
        if (qEnc) {
          list.push(`${u.origin}/search?q=${qEnc}`, `${u.origin}/catalog?search=${qEnc}`);
        }
        const paged = new URL(safe);
        if (p > 1) paged.searchParams.set('page', String(p));
        list.push(paged.toString());
        if (p === 1) {
          list.push(`${u.origin}/manga`, `${u.origin}/catalog`);
        } else {
          list.push(`${u.origin}/manga?page=${p}`, `${u.origin}/catalog?page=${p}`);
        }
        return Array.from(new Set(list));
      } catch (_) {}
    }
  }
  return [];
}

async function mangaHubGetSourcePages(source) {
  const root = mangaHubSafeUrl(source.url);
  if (!root) throw new Error('Некорректный URL источника');
  const candidates = [root];
  const host = new URL(root).hostname.toLowerCase();
  const add = (paths) => candidates.push(...paths.map(p => mangaHubSafeUrl(p, root)));
  if (host.includes('yamiko')) {
    add(['/catalog', '/manga', '/updates', ...Array.from({ length: 5 }, (_, i) => '/catalog?page=' + (i + 1))]);
  } else if (host.includes('mangahub')) {
    add(['/explore', '/updates', ...Array.from({ length: 5 }, (_, i) => '/explore?page=' + (i + 1))]);
  } else if (host.includes('mangashi')) {
    add(['/manga', '/catalog', '/updates', ...Array.from({ length: 5 }, (_, i) => '/manga?page=' + (i + 1))]);
  } else if (host.includes('mangabuff')) {
    add(['/manga', ...Array.from({ length: 5 }, (_, i) => '/manga?page=' + (i + 1))]);
  } else {
    try {
      const parsed = new URL(root);
      const basePath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
      if (basePath) {
        add([`${basePath}?page=1`, `${basePath}?page=2`, `${basePath}?page=3`]);
      } else {
        add(['/manga', '/catalog', '/manga?page=2', '/catalog?page=2']);
      }
    } catch (_) {}
  }
  return Array.from(new Set(candidates.filter(Boolean)));
}

let mangaHubDbInit = null;
async function ensureMangaHubTables() {
  if (!mangaHubDbInit) mangaHubDbInit = pool.query(`
    CREATE TABLE IF NOT EXISTS public.manga_hub_sources (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE, priority INTEGER NOT NULL DEFAULT 50,
      scan_interval_minutes INTEGER NOT NULL DEFAULT 60,
      last_scanned_at TIMESTAMPTZ, last_error TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE public.manga_hub_sources ADD COLUMN IF NOT EXISTS scan_interval_minutes INTEGER NOT NULL DEFAULT 60;
    ALTER TABLE public.manga_hub_sources ADD COLUMN IF NOT EXISTS auto_import BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE public.manga_hub_sources ADD COLUMN IF NOT EXISTS max_per_run INTEGER NOT NULL DEFAULT 3;

    CREATE TABLE IF NOT EXISTS public.manga_hub_catalog (
      source_url TEXT PRIMARY KEY,
      source_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      cover TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      tags JSONB NOT NULL DEFAULT '[]'::jsonb,
      total_chapters INTEGER NOT NULL DEFAULT 0,
      manga_status TEXT NOT NULL DEFAULT 'Онгоинг',
      manga_id TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS manga_hub_catalog_source_idx ON public.manga_hub_catalog(source_name, updated_at DESC);

    CREATE TABLE IF NOT EXISTS public.manga_hub_download_jobs (
      id TEXT PRIMARY KEY,
      source_url TEXT NOT NULL,
      source_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      cover TEXT NOT NULL DEFAULT '',
      manga_status TEXT NOT NULL DEFAULT 'Онгоинг',
      manga_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      priority INTEGER NOT NULL DEFAULT 0,
      total_chapters INTEGER NOT NULL DEFAULT 0,
      downloaded_chapters INTEGER NOT NULL DEFAULT 0,
      skipped_chapters INTEGER NOT NULL DEFAULT 0,
      current_chapter_label TEXT NOT NULL DEFAULT '',
      current_page INTEGER NOT NULL DEFAULT 0,
      total_pages INTEGER NOT NULL DEFAULT 0,
      auto_sync BOOLEAN NOT NULL DEFAULT TRUE,
      is_auto_update BOOLEAN NOT NULL DEFAULT FALSE,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS manga_hub_download_jobs_status_idx
      ON public.manga_hub_download_jobs(status, priority DESC, created_at ASC);

    CREATE TABLE IF NOT EXISTS public.manga_hub_tracked (
      manga_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source_name TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL UNIQUE,
      cover TEXT NOT NULL DEFAULT '',
      manga_status TEXT NOT NULL DEFAULT 'Онгоинг',
      known_chapters INTEGER NOT NULL DEFAULT 0,
      auto_sync BOOLEAN NOT NULL DEFAULT TRUE,
      last_synced_at TIMESTAMPTZ,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS public.manga_hub_queue (
      fingerprint TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '',
      cover TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
      tags JSONB NOT NULL DEFAULT '[]'::jsonb, source_name TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL, chapter TEXT NOT NULL DEFAULT '',
      chapter_number NUMERIC, chapter_url TEXT NOT NULL DEFAULT '',
      total_chapters INTEGER NOT NULL DEFAULT 0, manga_status TEXT NOT NULL DEFAULT 'unknown',
      status TEXT NOT NULL DEFAULT 'waiting', priority INTEGER NOT NULL DEFAULT 0,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS public.manga_hub_chapter_links (
      id BIGSERIAL PRIMARY KEY, manga_id TEXT NOT NULL, chapter_key TEXT NOT NULL,
      chapter_label TEXT NOT NULL DEFAULT '', chapter_number NUMERIC,
      source_name TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL,
      chapter_url TEXT NOT NULL, last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(manga_id, chapter_key, chapter_url)
    );
  `).catch(e => { mangaHubDbInit = null; throw e; });
  await mangaHubDbInit;
}

function mangaHubSourceId(url) { return 'src_' + crypto.createHash('sha1').update(url).digest('hex').slice(0, 16); }

async function mangaHubSeedDefaultSources() {
  const defaults = [
    ['MangaShi', 'https://mangashi.org/', 1],
    ['MangaHub', 'https://mangahub.ru/', 2],
    ['Yamiko', 'https://yamiko.me/catalog', 3],
    ['MangaBuff', 'https://mangabuff.ru/manga', 4],
  ];
  for (const [name, url, priority] of defaults) {
    await pool.query(
      'INSERT INTO public.manga_hub_sources(id,name,url,enabled,priority,scan_interval_minutes) VALUES($1,$2,$3,TRUE,$4,60) ON CONFLICT(url) DO NOTHING',
      [mangaHubSourceId(url), name, url, priority]
    );
  }
}

async function mangaHubUpsertCatalogCard(card) {
  if (!card || !card.sourceUrl || !card.title) return;
  await pool.query(
    `INSERT INTO public.manga_hub_catalog
     (source_url, source_name, title, author, cover, description, tags, total_chapters, manga_status, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,NOW())
     ON CONFLICT(source_url) DO UPDATE SET
       source_name = COALESCE(NULLIF(EXCLUDED.source_name, ''), public.manga_hub_catalog.source_name),
       title = EXCLUDED.title,
       author = COALESCE(NULLIF(EXCLUDED.author, ''), public.manga_hub_catalog.author),
       cover = COALESCE(NULLIF(EXCLUDED.cover, ''), public.manga_hub_catalog.cover),
       description = COALESCE(NULLIF(EXCLUDED.description, ''), public.manga_hub_catalog.description),
       tags = CASE WHEN jsonb_array_length(EXCLUDED.tags) > 0 THEN EXCLUDED.tags ELSE public.manga_hub_catalog.tags END,
       total_chapters = GREATEST(public.manga_hub_catalog.total_chapters, EXCLUDED.total_chapters),
       manga_status = COALESCE(NULLIF(EXCLUDED.manga_status, ''), public.manga_hub_catalog.manga_status),
       updated_at = NOW()`,
    [
      card.sourceUrl,
      card.sourceName || mangaHubDetectSourceName(card.sourceUrl),
      card.title,
      card.author || '',
      card.cover || '',
      card.description || '',
      JSON.stringify(Array.isArray(card.tags) ? card.tags : []),
      Number(card.totalChapters) || 0,
      card.mangaStatus || 'Онгоинг',
    ]
  );
}

// ============================================================================
// СОХРАНЕНИЕ ГЛАВЫ И СОЗДАНИЕ МАНГИ В БАЗЕ MCITY + TELEGRAM
// ============================================================================
async function mangaHubResolveOrCreateManga(parsedManga, chaptersCount) {
  await ensureVkMangaAndChaptersSchema();
  const normKey = ymNormalizeMangaTitleKey(parsedManga.title);
  const { rows: allMangas } = await pool.query(
    'SELECT id, title, cover, author, description, status, media_type, release_year, genres, tags, chapters_count FROM public.mangas'
  ).catch(async () => {
    return pool.query('SELECT id, title, cover, author, description, status, tags, chapters_count FROM public.mangas');
  });

  let existing = null;
  const requestedMangaId = String(parsedManga.targetMangaId || '').trim();
  if (requestedMangaId) {
    existing = allMangas.find((row) => String(row.id) === requestedMangaId) || null;
  }
  if (!existing && normKey) {
    existing = allMangas.find((row) => ymNormalizeMangaTitleKey(row.title) === normKey) || null;
  }
  // Поддержка двуязычных заголовков вида «Второй брак императрицы / Second marriage of the Empress»
  if (!existing && parsedManga.title) {
    const titleParts = String(parsedManga.title)
      .split(/[\/|—–]+/)
      .map((p) => ymNormalizeMangaTitleKey(p))
      .filter((p) => p.length >= 4);
    if (titleParts.length > 0) {
      existing = allMangas.find((row) => {
        const rowParts = String(row.title || '')
          .split(/[\/|—–]+/)
          .map((p) => ymNormalizeMangaTitleKey(p))
          .filter((p) => p.length >= 4);
        return rowParts.some((rp) => titleParts.includes(rp));
      }) || null;
    }
  }

  const targetId = existing
    ? String(existing.id)
    : 'mh_' + crypto.createHash('sha1').update(normKey || parsedManga.sourceUrl).digest('hex').slice(0, 16);

  let resolvedCover = existing && existing.cover ? String(existing.cover) : '';
  if (parsedManga.cover && ymIsBrokenOrExternalCover(resolvedCover)) {
    try {
      const mirrored = await mangaHubMirrorImageToTelegram(
        parsedManga.cover,
        `${targetId}_cover`,
        parsedManga.sourceUrl,
        true
      );
      if (mirrored) resolvedCover = mirrored;
    } catch (covErr) {
      console.warn(`[MangaHub] Обложка «${parsedManga.title}»:`, covErr.message || covErr);
      if (!resolvedCover) resolvedCover = parsedManga.cover;
    }
  }

  const genresArr = (Array.isArray(parsedManga.genres) && parsedManga.genres.length > 0)
    ? parsedManga.genres.map(g => String(g).trim()).filter(Boolean).slice(0, 15)
    : (Array.isArray(existing?.genres) ? existing.genres : []);

  const tagsArr = (Array.isArray(parsedManga.tags) && parsedManga.tags.length > 0)
    ? parsedManga.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 20)
    : (Array.isArray(existing?.tags) && existing.tags.length > 0 ? existing.tags : (genresArr.length ? genresArr : [parsedManga.source || 'Манхва']));

  const mangaStatus = parsedManga.status || existing?.status || 'Онгоинг';
  const mediaType = parsedManga.mediaType || parsedManga.media_type || existing?.media_type || 'Манхва';
  const releaseYear = parsedManga.releaseYear || parsedManga.release_year || existing?.release_year || '';
  const finalTitle = (existing && existing.title) || parsedManga.title;
  const finalAuthor = parsedManga.author || (existing && existing.author) || parsedManga.source || 'Mcity';
  const finalDesc = (existing && existing.description) || '';
  const localChaptersCount = Number(existing?.chapters_count || 0);

  await pool.query(
    `INSERT INTO public.mangas (id, title, author, cover, description, status, media_type, release_year, genres, is_hidden, tags, chapters_count)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text[],FALSE,$10::text[],$11)
     ON CONFLICT (id) DO UPDATE SET
       cover = COALESCE(NULLIF(EXCLUDED.cover, ''), public.mangas.cover),
       author = COALESCE(NULLIF(EXCLUDED.author, ''), public.mangas.author),
       description = COALESCE(NULLIF(EXCLUDED.description, ''), public.mangas.description),
       status = COALESCE(NULLIF(EXCLUDED.status, ''), public.mangas.status),
       media_type = COALESCE(NULLIF(EXCLUDED.media_type, ''), public.mangas.media_type),
       release_year = COALESCE(NULLIF(EXCLUDED.release_year, ''), public.mangas.release_year),
       genres = CASE WHEN array_length(EXCLUDED.genres, 1) > 0 THEN EXCLUDED.genres ELSE public.mangas.genres END,
       tags = CASE WHEN array_length(EXCLUDED.tags, 1) > 0 THEN EXCLUDED.tags ELSE public.mangas.tags END,
       is_hidden = FALSE`,
    [
      targetId,
      finalTitle,
      finalAuthor,
      resolvedCover,
      finalDesc,
      mangaStatus,
      mediaType,
      releaseYear,
      genresArr,
      tagsArr,
      localChaptersCount,
    ]
  );

  const mangaRecord = {
    id: targetId,
    title: finalTitle,
    author: finalAuthor,
    cover: resolvedCover,
    description: finalDesc,
    status: mangaStatus,
    mediaType,
    media_type: mediaType,
    releaseYear,
    release_year: releaseYear,
    genres: genresArr,
    tags: tagsArr,
    is_hidden: false,
    chapters_count: localChaptersCount,
  };

  await syncMangaAndChapterToSupabaseGateway(mangaRecord, null);
  return mangaRecord;
}

async function mangaHubSaveChapterToDbAndSupabase(mangaId, mangaTitle, chapterSeq, chapterTitle, storedPages, sourceName) {
  const payloadPages = JSON.stringify(storedPages);
  const srcLib = sourceName || 'MangaHub';
  const mid = String(mangaId);
  const chNum = Number(chapterSeq);
  chapterTitle = mangaHubCleanChapterTitle(chapterTitle, chNum);

  const existingByNum = await pool.query(
    'SELECT id FROM public.chapters WHERE manga_id::text = $1 AND chapter_number = $2 LIMIT 1',
    [mid, chNum]
  );

  if (existingByNum.rows.length > 0) {
    const existingId = String(existingByNum.rows[0].id);
    try {
      await pool.query(
        `UPDATE public.chapters SET title = $2, pages = $3::jsonb, source_library = $4 WHERE id::text = $1`,
        [existingId, chapterTitle, payloadPages, srcLib]
      );
    } catch (_) {
      await pool.query(
        `UPDATE public.chapters SET title = $2, pages = $3::jsonb WHERE id::text = $1`,
        [existingId, chapterTitle, payloadPages]
      );
    }
  } else {
    try {
      await pool.query(
        `INSERT INTO public.chapters (manga_id, chapter_number, title, pages, source_library)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [mid, chNum, chapterTitle, payloadPages, srcLib]
      );
    } catch (_) {
      await pool.query(
        `INSERT INTO public.chapters (manga_id, chapter_number, title, pages)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [mid, chNum, chapterTitle, payloadPages]
      );
    }
  }

  const countRes = await pool.query(
    'UPDATE public.mangas SET chapters_count = (SELECT COUNT(*)::int FROM public.chapters WHERE manga_id::text = $1) WHERE id::text = $1 RETURNING chapters_count',
    [mid]
  );
  const realCount = countRes.rows[0] ? Number(countRes.rows[0].chapters_count || 0) : undefined;

  await syncMangaAndChapterToSupabaseGateway(
    realCount !== undefined ? { id: String(mangaId), chapters_count: realCount, _partialUpdate: true } : null,
    {
      manga_id: String(mangaId),
      chapter_number: Number(chapterSeq),
      title: chapterTitle,
      pages: storedPages,
      source_library: srcLib,
    }
  );
  return realCount;
}

// ============================================================================
// ОЧЕРЕДЬ ЗАКАЧКИ (ПОСТАНОВКА И ФОНОВОЕ ВЫПОЛНЕНИЕ НА СЕРВЕРЕ)
// ============================================================================
async function mangaHubEnqueueDownloadJob(item, options = {}) {
  await ensureMangaHubTables();
  await ensureVkMangaAndChaptersSchema();
  let sourceUrl = mangaHubSafeUrl(item?.sourceUrl || item?.url);
  if (!sourceUrl) throw new Error('Некорректная ссылка на мангу (укажите публичный http/https URL)');
  // Если вставили ссылку на конкретную главу — автоматически приводим к URL карточки самой манги
  const derivedParent = mangaHubGetMangaPathPrefix(sourceUrl);
  if (
    derivedParent &&
    (/\/(?:chapter|chapters|read|glava[-_])/i.test(sourceUrl) ||
     /\/(?:manga|title|comics|manhwa)\/[^/]+\/\d+(?:[.,]\d+)?\/\d+(?:[.,]\d+)?(?:\/|[?#]|$)/i.test(sourceUrl))
  ) {
    sourceUrl = derivedParent;
  }
  const sourceName = mangaHubNormalizeText(item?.sourceName || item?.source) || mangaHubDetectSourceName(sourceUrl);
  const autoSync = item?.autoSync !== false;
  const isAutoUpdate = Boolean(options.isAutoUpdate);

  // СРАЗУ парсим страницу тайтла и создаём полноценный профиль манги у нас на сайте
  let parsedMeta = null;
  if (!isAutoUpdate) {
    try {
      let fetched = await mangaHubFetchHtml(sourceUrl);
      parsedMeta = mangaHubExtractMangaFromPage(fetched.html, fetched.url, sourceName);
      if ((!parsedMeta || !parsedMeta.chapters || parsedMeta.chapters.length === 0) && !fetched.viaBrowserProxy && BROWSER_PROXY_URL) {
        try {
          console.warn(`[BrowserProxy Fallback][Title Enqueue] На ${sourceUrl} не найдены главы напрямую -> пробуем Playwright`);
          const proxied = await fetchHtmlViaBrowserProxy(sourceUrl, { scroll: true, priority: 10 });
          if (proxied && proxied.html) {
            const p2 = mangaHubExtractMangaFromPage(proxied.html, proxied.url || sourceUrl, sourceName);
            if (p2 && (!parsedMeta || (p2.chapters?.length || 0) > (parsedMeta.chapters?.length || 0))) {
              parsedMeta = p2;
            }
          }
        } catch (pxErr) {
          console.warn(`[BrowserProxy Fallback][Title Enqueue] ошибка:`, pxErr.message || pxErr);
        }
      }
    } catch (metaErr) {
      console.warn(`[MangaHub Enqueue Meta] ${sourceUrl}:`, metaErr.message || metaErr);
    }
  }

  const title = mangaHubNormalizeText(parsedMeta?.title || item?.title) || 'Без названия';
  if (parsedMeta && !mcityIsRussianManga({ title, description: parsedMeta.description }, 0)) {
    throw new Error(`Тайтл «${title}» пропущен: разрешён только русский перевод`);
  }
  const coverRaw = parsedMeta?.cover || mangaHubSafeAssetUrl(item?.cover || '', sourceUrl);
  const mangaStatus = mangaHubNormalizeText(parsedMeta?.status || item?.mangaStatus || item?.status) || 'Онгоинг';
  const totalChapters = Math.max(
    Number(parsedMeta?.totalChapters || 0),
    Number(parsedMeta?.chapters?.length || 0),
    Number(item?.totalChapters || item?.chapters_count || 0)
  );

  // Создаём профиль манги в БД (mangas) и синхронизируем с Supabase прямо сейчас!
  let createdManga = null;
  try {
    createdManga = await mangaHubResolveOrCreateManga({
      targetMangaId: item?.mangaId || item?.manga_id || '',
      title,
      author: parsedMeta?.author || item?.author || sourceName,
      cover: coverRaw,
      description: '',
      status: mangaStatus,
      mediaType: parsedMeta?.mediaType || 'Манхва',
      releaseYear: parsedMeta?.releaseYear || '',
      genres: Array.isArray(parsedMeta?.genres) ? parsedMeta.genres : [],
      tags: Array.isArray(parsedMeta?.tags) ? parsedMeta.tags : (Array.isArray(item?.tags) ? item.tags : []),
      source: sourceName,
      sourceUrl,
    }, 0);

    // Привязываем в каталоге и в отслеживании сразу
    await pool.query(
      `UPDATE public.manga_hub_catalog
       SET manga_id = $2, title = $3, cover = COALESCE(NULLIF($4, ''), cover),
           total_chapters = GREATEST(total_chapters, $5), manga_status = $6, updated_at = NOW()
       WHERE source_url = $1`,
      [sourceUrl, createdManga.id, createdManga.title, createdManga.cover || '', totalChapters, mangaStatus]
    ).catch(() => {});

    await pool.query(
      `INSERT INTO public.manga_hub_tracked
       (manga_id, title, source_name, source_url, cover, manga_status, known_chapters, auto_sync, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (manga_id) DO UPDATE SET
         title = EXCLUDED.title,
         source_name = EXCLUDED.source_name,
         source_url = EXCLUDED.source_url,
         cover = COALESCE(NULLIF(EXCLUDED.cover, ''), public.manga_hub_tracked.cover),
         manga_status = EXCLUDED.manga_status,
         known_chapters = CASE WHEN EXCLUDED.known_chapters > 0 THEN EXCLUDED.known_chapters ELSE public.manga_hub_tracked.known_chapters END,
         updated_at = NOW()`,
      [createdManga.id, createdManga.title, sourceName, sourceUrl, createdManga.cover || '', mangaStatus, totalChapters, autoSync]
    ).catch(() => {});
  } catch (createErr) {
    console.warn(`[MangaHub Enqueue CreateProfile] ${title}:`, createErr.message || createErr);
  }

  const finalMangaId = createdManga?.id || item?.mangaId || null;
  const finalCover = createdManga?.cover || coverRaw;

  // Если эта манга уже в очереди или качается — возвращаем её (а если была на паузе и запущена вручную — возобновляем!)
  const existing = await pool.query(
    `SELECT * FROM public.manga_hub_download_jobs
     WHERE source_url = $1 AND status IN ('queued', 'downloading', 'paused')
     ORDER BY created_at DESC LIMIT 1`,
    [sourceUrl]
  );
  if (existing.rows.length > 0) {
    const exJob = existing.rows[0];
    if (exJob.status === 'paused' && !isAutoUpdate) {
      const resumed = await pool.query(
        `UPDATE public.manga_hub_download_jobs SET status = 'queued', last_error = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [exJob.id]
      );
      setTimeout(() => { mangaHubProcessNextDownloadJob().catch(() => {}); }, 200);
      return { job: resumed.rows[0] || exJob, manga: createdManga, alreadyQueued: false };
    }
    return { job: exJob, manga: createdManga, alreadyQueued: true };
  }

  const jobId = 'dl_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  const priority = Number(item?.priority ?? (isAutoUpdate ? -5 : 10));
  const { rows } = await pool.query(
    `INSERT INTO public.manga_hub_download_jobs
     (id, source_url, source_name, title, cover, manga_status, manga_id, status, priority, total_chapters, auto_sync, is_auto_update)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'queued',$8,$9,$10,$11)
     RETURNING *`,
    [jobId, sourceUrl, sourceName, createdManga?.title || title, finalCover, mangaStatus, finalMangaId, priority, totalChapters, autoSync, isAutoUpdate]
  );

  // Сразу будим воркер очереди
  setTimeout(() => { mangaHubProcessNextDownloadJob().catch(() => {}); }, 200);
  return { job: rows[0], manga: createdManga, alreadyQueued: false };
}

const MANGA_HUB_CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.MANGA_HUB_CONCURRENCY) || 3));
const MANGA_HUB_BATCH_CHAPTERS = Math.max(5, Math.min(200, Number(process.env.MANGA_HUB_BATCH_CHAPTERS) || 50));
const mangaHubActiveJobIds = new Set();
const mangaHubBusyLinkBots = new Set(); // botIndex ботов #4-#5-#6, занятых текущими задачами
const mangaHubJobBotMap = new Map(); // jobId -> botIndex

function acquireLinkDownloadBot(jobId) {
  const linkBots = getLinkDownloadBots();
  const freeBot = linkBots.find((b) => !mangaHubBusyLinkBots.has(b.botIndex));
  if (!freeBot) return null;
  mangaHubBusyLinkBots.add(freeBot.botIndex);
  mangaHubJobBotMap.set(jobId, freeBot.botIndex);
  const botSlot = TG_ACTIVE_BOTS.findIndex((b) => b.botIndex === freeBot.botIndex);
  return {
    botIndex: freeBot.botIndex,
    botSlot: botSlot >= 0 ? botSlot : 0,
  };
}

function releaseLinkDownloadBot(jobId) {
  const botIndex = mangaHubJobBotMap.get(jobId);
  if (botIndex != null) {
    mangaHubBusyLinkBots.delete(botIndex);
    mangaHubJobBotMap.delete(jobId);
  }
}

function mangaHubBuildSequentialChapterUrl(sourceUrl, prevChapterUrl, targetNum) {
  if (prevChapterUrl) {
    // Заменяем номер в URL ТОЛЬКО если в prevChapterUrl действительно стоял (targetNum - 1),
    // а не внутренний ID главы вроде /chapter/14923
    const m = prevChapterUrl.match(/(\/(?:(?:tom|vol)[_-]\d+[_-])?(?:chapter|chapters|ch|glava|read|episode)[\/_-])(\d+)([\/?#]|$)/i);
    if (m && Number(m[2]) === targetNum - 1) {
      const replaced = prevChapterUrl.replace(/(\/(?:(?:tom|vol)[_-]\d+[_-])?(?:chapter|chapters|ch|glava|read|episode)[\/_-])(\d+)([\/?#]|$)/i, `$1${targetNum}$3`);
      if (replaced !== prevChapterUrl && mangaHubSafeUrl(replaced)) {
        return replaced;
      }
    }
  }
  // Поддержка шаблона /manga/<slug>/<vol>/<chapter> (например mangabuff.ru)
  if (prevChapterUrl) {
    const mbM = prevChapterUrl.match(/(\/(?:manga|title|comics|manhwa)\/[^/]+\/\d+\/)(\d+)(\/|[?#]|$)/i);
    if (mbM && Number(mbM[2]) === targetNum - 1) {
      const replaced = prevChapterUrl.replace(/(\/(?:manga|title|comics|manhwa)\/[^/]+\/\d+\/)(\d+)(\/|[?#]|$)/i, `$1${targetNum}$3`);
      if (replaced !== prevChapterUrl && mangaHubSafeUrl(replaced)) {
        return replaced;
      }
    }
  }
  // Для mangashi.org стандартный шаблон глав: /manga/<slug>/glava-<N>
  if (sourceUrl && /manga-?shi\.org/i.test(sourceUrl)) {
    const prefix = mangaHubGetMangaPathPrefix(sourceUrl);
    if (prefix) {
      const cand = `${prefix}/glava-${targetNum}`;
      if (mangaHubSafeUrl(cand)) return cand;
    }
  }
  // Для mangabuff.ru стандартный шаблон глав: /manga/<slug>/1/<N>
  if (sourceUrl && /mangabuff\.ru/i.test(sourceUrl)) {
    const prefix = mangaHubGetMangaPathPrefix(sourceUrl);
    if (prefix) {
      const cand = `${prefix}/1/${targetNum}`;
      if (mangaHubSafeUrl(cand)) return cand;
    }
  }
  return null;
}

async function mangaHubVerifyChapterNumberFromPage(chapterUrl, expectedNum, excludeCoverUrl = '') {
  try {
    const fetched = await mangaHubFetchHtml(chapterUrl, chapterUrl);
    const $ = cheerio.load(fetched.html);
    const h1 = mangaHubNormalizeText($('h1').first().text());
    const ogTitle = mangaHubNormalizeText($('meta[property="og:title"]').attr('content'));
    const docTitle = mangaHubNormalizeText($('title').first().text());

    // Проверяем ТОЛЬКО явный номер главы ("Глава N" / "Chapter N"), чтобы год (2024) или числа в названии манги не ломали проверку!
    const urlVolChapM = String(fetched.url || chapterUrl || '').match(/\/(?:manga|title|comics|manhwa)\/[^/]+\/\d+(?:[.,]\d+)?\/(\d+(?:[.,]\d+)?)(?:\/|[?#]|$)/i);
    const urlVolChapNum = urlVolChapM ? Number(urlVolChapM[1].replace(',', '.')) : null;
    const detected =
      ymParseExplicitChapterNumber(h1) ??
      ymParseExplicitChapterNumber(ogTitle) ??
      ymParseExplicitChapterNumber(docTitle) ??
      (urlVolChapNum != null && Number.isFinite(urlVolChapNum) ? urlVolChapNum : null);

    // Если на странице ЯВНО написано "Глава 311", а мы ждём главу 2 — отклоняем!
    if (detected != null && Number.isFinite(detected) && Math.floor(detected) !== expectedNum) {
      return { ok: false, detectedNum: detected, title: h1 || ogTitle || docTitle };
    }
    const rawCandidateTitle = (h1 && !/^глава$/i.test(h1) && h1.length <= 120 && !mangaHubIsBadChapterTitle(h1))
      ? h1
      : (ogTitle && ymParseExplicitChapterNumber(ogTitle) === expectedNum && !mangaHubIsBadChapterTitle(ogTitle) ? ogTitle.slice(0, 120) : `Глава ${expectedNum}`);
    const cleanTitle = mangaHubCleanChapterTitle(rawCandidateTitle, expectedNum);

    return {
      ok: true,
      detectedNum: detected ?? expectedNum,
      title: cleanTitle,
      html: fetched.html,
      finalUrl: fetched.url,
    };
  } catch (err) {
    console.warn(`[MangaHub Verify] ch ${expectedNum} (${chapterUrl}):`, err.message || err);
    return { ok: false, detectedNum: null, title: '' };
  }
}

// Загружаем нужную страницу пагинации списка глав (?page=N) для yamiko.me / mangashi.org / mangahub.ru
async function mangaHubFetchPaginatedChaptersForTarget(parsedManga, chaptersByNum, targetNum, remoteTotalChapters) {
  if (!parsedManga || !parsedManga.sourceUrl) return;
  if (!parsedManga._visitedListPages) parsedManga._visitedListPages = new Set([parsedManga.sourceUrl]);

  const candidatePageUrls = [];
  const addPageUrl = (u) => {
    const safe = mangaHubSafeUrl(u, parsedManga.sourceUrl);
    if (safe && !parsedManga._visitedListPages.has(safe) && !candidatePageUrls.includes(safe)) {
      candidatePageUrls.push(safe);
    }
  };

  try {
    const u = new URL(parsedManga.sourceUrl);
    const host = u.hostname.toLowerCase();
    const baseNoQuery = `${u.origin}${u.pathname}`;
    const total = Number(remoteTotalChapters || parsedManga.totalChapters || 0);

    // На yamiko.me список глав идёт от новых к старым по 30 глав на страницу (?page=1..N)
    if (host.includes('yamiko') && total > 30 && total <= 5000) {
      const perPage = 30;
      const maxP = Math.ceil(total / perPage);
      const estPage = Math.max(1, Math.min(maxP, Math.ceil((total - targetNum + 1) / perPage)));
      addPageUrl(`${baseNoQuery}?page=${estPage}`);
      if (estPage > 1) addPageUrl(`${baseNoQuery}?page=${estPage - 1}`);
      if (estPage < maxP) addPageUrl(`${baseNoQuery}?page=${estPage + 1}`);
    } else if (host.includes('mangashi') || host.includes('manga-shi') || host.includes('mangahub')) {
      for (let p = 2; p <= 5; p++) {
        addPageUrl(`${baseNoQuery}?page=${p}`);
      }
      if (host.includes('mangahub')) {
        const slug = u.pathname.replace(/^\/title\//i, '').replace(/\/+$/, '');
        if (slug && !slug.includes('/')) {
          for (let p = 2; p <= 4; p++) {
            addPageUrl(`${u.origin}/chapters/${slug}?page=${p}`);
          }
        }
      }
    }
  } catch (_) {}

  for (const listUrl of candidatePageUrls.slice(0, 4)) {
    if (chaptersByNum.has(targetNum)) break;
    parsedManga._visitedListPages.add(listUrl);
    try {
      const fetched = await mangaHubFetchHtml(listUrl, parsedManga.sourceUrl);
      const pageParsed = mangaHubExtractMangaFromPage(fetched.html, fetched.url, parsedManga.source);
      for (const ch of (pageParsed?.chapters || [])) {
        if (ch && ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber))) {
          const n = Math.floor(Number(ch.chapterNumber));
          if (n >= 1 && n <= 5000 && !chaptersByNum.has(n)) {
            chaptersByNum.set(n, { ...ch, chapterNumber: n });
          }
        }
      }
    } catch (_) {}
  }
}

// Умный прыжок по цепочке глав (например 1 -> 6 -> 11 -> ... -> 46 на yamiko.me и mangashi.org)
// Каждая страница главы на yamiko.me содержит ссылки на следующие ~5 глав, поэтому до 46-й добираемся за 8-9 запросов.
async function mangaHubWalkChapterChainToTarget(parsedManga, chaptersByNum, targetNum, prevChapterUrl, mangaIdForCache = null) {
  if (!parsedManga) return;
  if (!parsedManga._visitedChainUrls) parsedManga._visitedChainUrls = new Set();

  const cacheChapterLink = async (num, label, url) => {
    if (!mangaIdForCache || !url || !Number.isFinite(num) || num < 1 || num > 5000) return;
    await pool.query(
      `INSERT INTO public.manga_hub_chapter_links (manga_id, chapter_key, chapter_label, chapter_number, source_name, source_url, chapter_url, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (manga_id, chapter_key, chapter_url) DO UPDATE SET last_seen_at = NOW()`,
      [String(mangaIdForCache), `n:${num}`, label || `Глава ${num}`, num, parsedManga.source || '', parsedManga.sourceUrl || '', url]
    ).catch(() => {});
  };

  const harvestFromPage = async (pageHtml, pageUrl) => {
    const $ = cheerio.load(pageHtml);
    const isYamikoPage = /yamiko\.me/i.test(pageUrl);
    let mangaPrefix = '';
    try {
      const pu = new URL(pageUrl);
      const pm = pu.pathname.match(/^(\/(?:manga|title|comics|manhwa)\/[^/]+)/i);
      if (pm) mangaPrefix = `${pu.origin}${pm[1]}`;
    } catch (_) {}

    let addedCount = 0;

    // 1. Все <a> со ссылками на главы текущего тайтла
    $('a[href]').each((_, el) => {
      const href = mangaHubSafeUrl($(el).attr('href'), pageUrl);
      if (!href || href === pageUrl) return;
      if (!mangaHubIsSameMangaChapterUrl(href, parsedManga.sourceUrl || pageUrl)) {
        return;
      }
      const label = mangaHubNormalizeText($(el).text());
      if (!mangaHubLooksLikeChapter(label, href)) return;
      const num = ymParseExplicitChapterNumber(label) ?? (isYamikoPage ? null : ymParseExplicitChapterNumber(href));
      if (num != null && Number.isFinite(num)) {
        const n = Math.floor(num);
        if (n >= 1 && n <= 5000 && !chaptersByNum.has(n)) {
          chaptersByNum.set(n, { chapter: label || `Глава ${n}`, chapterNumber: n, chapterUrl: href });
          addedCount++;
        }
      }
    });

    // 2. Встроенный JSON страницы главы
    for (const jch of ymExtractChaptersFromEmbeddedJson(pageHtml, pageUrl)) {
      const n = Math.floor(Number(jch.chapterNumber));
      if (n >= 1 && n <= 5000 && jch.chapterUrl && !chaptersByNum.has(n)) {
        chaptersByNum.set(n, { chapter: jch.chapter || `Глава ${n}`, chapterNumber: n, chapterUrl: jch.chapterUrl });
        addedCount++;
      }
    }

    return addedCount;
  };

  // Делаем до 25 прыжков вперёд от ближайшей известной главы < targetNum
  const maxHops = 25;
  for (let hop = 0; hop < maxHops && !chaptersByNum.has(targetNum); hop++) {
    // Выбираем ближайшую известную главу строго ниже targetNum, которую ещё не посещали
    let bestBelowNum = -1;
    let bestBelowUrl = null;
    for (const [n, ch] of chaptersByNum.entries()) {
      if (n < targetNum && n > bestBelowNum && ch?.chapterUrl && !parsedManga._visitedChainUrls.has(ch.chapterUrl)) {
        bestBelowNum = n;
        bestBelowUrl = ch.chapterUrl;
      }
    }
    if (!bestBelowUrl && prevChapterUrl && !parsedManga._visitedChainUrls.has(prevChapterUrl)) {
      bestBelowUrl = prevChapterUrl;
    }
    // Если ниже targetNum ничего нет, пробуем ближайшую главу чуть выше targetNum (шаг назад)
    if (!bestBelowUrl) {
      let bestAboveNum = Infinity;
      for (const [n, ch] of chaptersByNum.entries()) {
        if (n > targetNum && n < bestAboveNum && n - targetNum <= 25 && ch?.chapterUrl && !parsedManga._visitedChainUrls.has(ch.chapterUrl)) {
          bestAboveNum = n;
          bestBelowUrl = ch.chapterUrl;
        }
      }
    }
    if (!bestBelowUrl) break;

    parsedManga._visitedChainUrls.add(bestBelowUrl);
    try {
      const page = await mangaHubFetchHtml(bestBelowUrl, parsedManga.sourceUrl);
      const added = await harvestFromPage(page.html, page.url);
      if (chaptersByNum.has(targetNum)) {
        const found = chaptersByNum.get(targetNum);
        await cacheChapterLink(targetNum, found.chapter, found.chapterUrl);
        break;
      }
      // Кэшируем ключевую точку прыжка, чтобы в следующем цикле не прыгать с 1-й главы заново
      let maxDiscoveredBelow = -1;
      for (const n of chaptersByNum.keys()) {
        if (n < targetNum && n > maxDiscoveredBelow) maxDiscoveredBelow = n;
      }
      if (maxDiscoveredBelow > bestBelowNum && chaptersByNum.has(maxDiscoveredBelow)) {
        const hopRef = chaptersByNum.get(maxDiscoveredBelow);
        await cacheChapterLink(maxDiscoveredBelow, hopRef.chapter, hopRef.chapterUrl);
      }
      if (added === 0 && bestBelowNum === -1) break;
    } catch (_) {
      break;
    }
    await ymSleep(140);
  }
}

async function mangaHubFindNextSequentialChapter(parsedManga, chaptersByNum, targetNum, prevChapterUrl, remoteTotalChapters = 0, mangaIdForCache = null) {
  const verifiedUrlsInStep = new Set();
  const verifyOnce = async (u) => {
    const norm = ymStripQuery(String(u || '')).toLowerCase();
    if (!norm || verifiedUrlsInStep.has(norm)) {
      return { ok: false, skippedDuplicate: true };
    }
    verifiedUrlsInStep.add(norm);
    return mangaHubVerifyChapterNumberFromPage(u, targetNum, parsedManga.cover);
  };

  // 0. Если targetNum ещё нет в карте, пробуем подгрузить пагинацию (?page=N)
  if (!chaptersByNum.has(targetNum)) {
    await mangaHubFetchPaginatedChaptersForTarget(parsedManga, chaptersByNum, targetNum, remoteTotalChapters);
  }

  // 0b. Если всё ещё нет — прыгаем по цепочке глав (1 -> 6 -> 11 -> ... -> targetNum)
  if (!chaptersByNum.has(targetNum)) {
    await mangaHubWalkChapterChainToTarget(parsedManga, chaptersByNum, targetNum, prevChapterUrl, mangaIdForCache);
  }

  // 1. Проверяем, есть ли уже нужный номер в собранном списке глав
  if (chaptersByNum.has(targetNum)) {
    const cand = chaptersByNum.get(targetNum);
    const check = await verifyOnce(cand.chapterUrl);
    if (check.ok) {
      return {
        ...cand,
        chapter: check.title || cand.chapter || `Глава ${targetNum}`,
        chapterNumber: targetNum,
        chapterUrl: check.finalUrl || cand.chapterUrl,
        _prefetchedHtml: check.html,
        _prefetchedFinalUrl: check.finalUrl,
      };
    }
  }

  // 2. Переходим на страницу предыдущей главы и ищем прямую ссылку на следующую главу (targetNum)
  if (prevChapterUrl) {
    try {
      const prevPage = await mangaHubFetchHtml(prevChapterUrl, parsedManga.sourceUrl);
      const $ = cheerio.load(prevPage.html);

      // 2a. Извлекаем реальные URL глав из JSON-гидратации страницы предыдущей главы
      for (const jch of ymExtractChaptersFromEmbeddedJson(prevPage.html, prevPage.url)) {
        const n = Math.floor(Number(jch.chapterNumber));
        if (n >= 1 && n <= 5000 && !chaptersByNum.has(n)) {
          chaptersByNum.set(n, { chapter: jch.chapter, chapterNumber: n, chapterUrl: jch.chapterUrl });
        }
      }
      if (chaptersByNum.has(targetNum)) {
        const cand = chaptersByNum.get(targetNum);
        const check = await verifyOnce(cand.chapterUrl);
        if (check.ok) {
          return {
            ...cand,
            chapter: check.title || cand.chapter || `Глава ${targetNum}`,
            chapterNumber: targetNum,
            chapterUrl: check.finalUrl || cand.chapterUrl,
            _prefetchedHtml: check.html,
            _prefetchedFinalUrl: check.finalUrl,
          };
        }
      }

      // 2b. Ищем ссылку с rel="next", текстом "Следующая" / "Вперёд", с явным номером targetNum или иконкой-кнопкой главы
      const candidatesFromLinks = [];
      const iconChapterLinks = [];
      const seenCandUrls = new Set();
      const isYamikoPrev = /yamiko\.me/i.test(prevPage.url);
      let prevMangaPrefix = '';
      try {
        const pu = new URL(prevPage.url);
        const pm = pu.pathname.match(/^(\/(?:manga|title|comics|manhwa)\/[^/]+)/i);
        if (pm) prevMangaPrefix = `${pu.origin}${pm[1]}`;
      } catch (_) {}

      const knownOtherUrls = new Set();
      for (const [kNum, kCh] of chaptersByNum.entries()) {
        if (kNum !== targetNum && kCh?.chapterUrl) {
          knownOtherUrls.add(ymStripQuery(kCh.chapterUrl).toLowerCase());
        }
      }

      $('a[href]').each((_, el) => {
        const href = mangaHubSafeUrl($(el).attr('href'), prevPage.url);
        if (!href || href === prevPage.url || seenCandUrls.has(href)) return;
        // Жёсткая защита: никогда не перепрыгиваем на чужую мангу из блока рекомендаций/обновлений!
        if (!mangaHubIsSameMangaChapterUrl(href, parsedManga.sourceUrl || prevPage.url)) return;
        const label = mangaHubNormalizeText($(el).text());
        const rel = String($(el).attr('rel') || '').toLowerCase();
        const aria = String($(el).attr('aria-label') || $(el).attr('title') || '').toLowerCase();

        const numFromLink = ymParseExplicitChapterNumber(label) ?? (isYamikoPrev ? null : ymParseExplicitChapterNumber(href));
        if (numFromLink === targetNum) {
          seenCandUrls.add(href);
          candidatesFromLinks.unshift({ chapter: label || `Глава ${targetNum}`, chapterNumber: targetNum, chapterUrl: href });
          return;
        }
        if (rel === 'next' || /следующ|впер[её]д|next\s*chapter/i.test(`${label} ${aria}`)) {
          if (numFromLink == null || numFromLink === targetNum) {
            seenCandUrls.add(href);
            candidatesFromLinks.push({ chapter: `Глава ${targetNum}`, chapterNumber: targetNum, chapterUrl: href });
            return;
          }
        }
        const normHrefNoQ = ymStripQuery(href).toLowerCase();
        if (
          !knownOtherUrls.has(normHrefNoQ) &&
          /\/(?:(?:chapter|chapters|read)\/[^/]+|glava[-_][^/]+)$/i.test(href) &&
          (!prevMangaPrefix || href.toLowerCase().startsWith(prevMangaPrefix.toLowerCase() + '/'))
        ) {
          seenCandUrls.add(href);
          iconChapterLinks.push({ chapter: label || `Глава ${targetNum}`, chapterNumber: targetNum, chapterUrl: href });
        }
      });

      for (const cand of [...candidatesFromLinks, ...iconChapterLinks.slice(0, 12)]) {
        const check = await verifyOnce(cand.chapterUrl);
        if (check.ok) {
          const verified = {
            chapter: check.title || cand.chapter,
            chapterNumber: targetNum,
            chapterUrl: check.finalUrl || cand.chapterUrl,
            _prefetchedHtml: check.html,
            _prefetchedFinalUrl: check.finalUrl,
          };
          chaptersByNum.set(targetNum, verified);
          return verified;
        }
      }

      // 2c. Fallback: все ссылки на главы на странице предыдущей главы
      const nearby = mangaHubExtractMangaFromPage(prevPage.html, prevPage.url, parsedManga.source);
      for (const ch of (nearby?.chapters || [])) {
        if (ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber))) {
          const n = Math.floor(Number(ch.chapterNumber));
          if (n >= 1 && n <= 5000 && !chaptersByNum.has(n)) chaptersByNum.set(n, ch);
        }
      }
      if (chaptersByNum.has(targetNum)) {
        const cand = chaptersByNum.get(targetNum);
        const check = await verifyOnce(cand.chapterUrl);
        if (check.ok) {
          return {
            ...cand,
            chapter: check.title || cand.chapter || `Глава ${targetNum}`,
            chapterNumber: targetNum,
            chapterUrl: check.finalUrl || cand.chapterUrl,
            _prefetchedHtml: check.html,
            _prefetchedFinalUrl: check.finalUrl,
          };
        }
      }
    } catch (_) {}
  }

  // 3. Пробуем прямой URL по шаблону /manga/<slug>/chapter/<targetNum> (только если prevChapterUrl имел номер targetNum - 1)
  const directUrl = mangaHubBuildSequentialChapterUrl(parsedManga.sourceUrl, prevChapterUrl, targetNum);
  if (directUrl) {
    const check = await verifyOnce(directUrl);
    if (check.ok) {
      try {
        const testPages = await mangaHubExtractChapterPageImages(
          check.finalUrl || directUrl,
          parsedManga.cover,
          { html: check.html, finalUrl: check.finalUrl }
        );
        if (testPages.length > 0) {
          const synthesized = {
            chapter: check.title || `Глава ${targetNum}`,
            chapterNumber: targetNum,
            chapterUrl: check.finalUrl || directUrl,
            _prefetchedPages: testPages,
          };
          chaptersByNum.set(targetNum, synthesized);
          return synthesized;
        }
      } catch (_) {}
    }
  }

  return null;
}

async function mangaHubRunSingleDownloadJob(job, assignedBot = null) {
  const botInfo = assignedBot || acquireLinkDownloadBot(job.id);
  mangaHubActiveJobIds.add(job.id);
  mangaHubDownloadWorkerActive = mangaHubActiveJobIds.size > 0;
  mangaHubCurrentJobId = job.id;

  try {
    // 1. Загружаем страницу манги и обновляем метаданные профиля
    const fetched = await mangaHubFetchHtml(job.source_url);
    let parsed = mangaHubExtractMangaFromPage(fetched.html, fetched.url, job.source_name || mangaHubDetectSourceName(fetched.url));
    if ((!parsed || !parsed.chapters || parsed.chapters.length === 0) && !fetched.viaBrowserProxy && BROWSER_PROXY_URL) {
      try {
        console.warn(`[BrowserProxy Fallback][Title Job] На ${job.source_url} не найдены главы напрямую -> рендерим через Playwright`);
        const proxied = await fetchHtmlViaBrowserProxy(job.source_url, { scroll: true, priority: 10 });
        if (proxied && proxied.html) {
          const p2 = mangaHubExtractMangaFromPage(proxied.html, proxied.url || job.source_url, job.source_name || mangaHubDetectSourceName(proxied.url || job.source_url));
          if (p2 && (!parsed || (p2.chapters?.length || 0) > (parsed.chapters?.length || 0))) {
            parsed = p2;
          }
        }
      } catch (pxErr) {
        console.warn(`[BrowserProxy Fallback][Title Job] ошибка:`, pxErr.message || pxErr);
      }
    }
    if (!parsed) throw new Error('Не удалось распознать карточку манги на странице источника');
    if (job.manga_id) parsed.targetMangaId = job.manga_id;

    parsed = await mangaHubExpandChapterList(parsed, { maxChapterPages: 6 });
    const rawChapters = Array.isArray(parsed.chapters) ? parsed.chapters : [];

    // Индексируем найденные главы по целому номеру (включая Пролог / Главу 0)
    const chaptersByNum = new Map();
    for (const ch of rawChapters) {
      if (ch && ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber))) {
        const n = Math.floor(Number(ch.chapterNumber));
        if (n >= 0 && !chaptersByNum.has(n)) {
          chaptersByNum.set(n, { ...ch, chapterNumber: n });
        }
      }
    }

    const safeParsedTotal = Number(parsed.totalChapters || 0) <= 5000 ? Number(parsed.totalChapters || 0) : 0;
    const maxIndexedNum = Array.from(chaptersByNum.keys()).filter(n => n <= 5000).reduce((m, n) => Math.max(m, n), 0);
    const remoteTotalChapters = Math.max(safeParsedTotal, rawChapters.length, maxIndexedNum);
    const foundNumsSample = Array.from(chaptersByNum.keys()).sort((a, b) => a - b).slice(0, 8).join(', ');
    console.log(`[MangaHub Job Info] «${parsed.title}»: remoteTotal=${remoteTotalChapters}, parsedChapters=${rawChapters.length}, indexedNums=${chaptersByNum.size} [${foundNumsSample || 'пусто'}]`);

    // 2. Создаём или обновляем профиль манги в БД (с точной обложкой, жанрами, тегами, годом, автором)
    const mangaRecord = await mangaHubResolveOrCreateManga(parsed, remoteTotalChapters);

    await pool.query(
      `UPDATE public.manga_hub_download_jobs
       SET title = $2, cover = $3, manga_status = $4, manga_id = $5,
           total_chapters = $6, updated_at = NOW()
       WHERE id = $1`,
      [job.id, mangaRecord.title, mangaRecord.cover || job.cover, mangaRecord.status || 'Онгоинг', mangaRecord.id, remoteTotalChapters]
    );

    await pool.query(
      `UPDATE public.manga_hub_catalog
       SET manga_id = $2, total_chapters = GREATEST(total_chapters, $3),
           manga_status = $4, cover = COALESCE(NULLIF($5, ''), cover), updated_at = NOW()
       WHERE source_url = $1`,
      [job.source_url, mangaRecord.id, remoteTotalChapters, mangaRecord.status || 'Онгоинг', mangaRecord.cover || '']
    ).catch(() => {});

    await pool.query(
      `INSERT INTO public.manga_hub_tracked
       (manga_id, title, source_name, source_url, cover, manga_status, known_chapters, auto_sync, last_synced_at, last_error, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NULL,NOW())
       ON CONFLICT (manga_id) DO UPDATE SET
         title = EXCLUDED.title,
         source_name = EXCLUDED.source_name,
         source_url = EXCLUDED.source_url,
         cover = COALESCE(NULLIF(EXCLUDED.cover, ''), public.manga_hub_tracked.cover),
         manga_status = EXCLUDED.manga_status,
         known_chapters = CASE WHEN EXCLUDED.known_chapters > 0 THEN EXCLUDED.known_chapters ELSE public.manga_hub_tracked.known_chapters END,
         last_synced_at = NOW(),
         last_error = NULL,
         updated_at = NOW()`,
      [
        mangaRecord.id,
        mangaRecord.title,
        parsed.source || job.source_name || mangaHubDetectSourceName(job.source_url),
        job.source_url,
        mangaRecord.cover || '',
        mangaRecord.status || 'Онгоинг',
        remoteTotalChapters,
        job.auto_sync !== false,
      ]
    );

    // Подгружаем ранее сохранённые реальные URL глав из manga_hub_chapter_links (важно, когда 1-я глава уже в БД!)
    try {
      const savedLinksRes = await pool.query(
        'SELECT chapter_number, chapter_label, chapter_url FROM public.manga_hub_chapter_links WHERE manga_id = $1 AND chapter_number IS NOT NULL',
        [String(mangaRecord.id)]
      );
      for (const lr of savedLinksRes.rows) {
        const ln = Math.floor(Number(lr.chapter_number));
        if (ln >= 1 && lr.chapter_url && !chaptersByNum.has(ln)) {
          chaptersByNum.set(ln, {
            chapter: lr.chapter_label || `Глава ${ln}`,
            chapterNumber: ln,
            chapterUrl: lr.chapter_url,
          });
        }
      }
    } catch (_) {}

    // 3. ПОСЛЕДОВАТЕЛЬНАЯ ПРОВЕРКА ГЛАВ (учитываем Пролог/0 или старт не с 1-й главы на источнике)
    const idx = await ymLoadExistingChapterIndexes(mangaRecord.id);
    const batchLimit = MANGA_HUB_BATCH_CHAPTERS; // до 50 глав за один проход (по умолчанию)
    const indexedNumsSorted = Array.from(chaptersByNum.keys()).sort((a, b) => a - b);
    const minFoundNum = indexedNumsSorted.length > 0 ? indexedNumsSorted[0] : 1;
    let startExpectedNum = 1;
    if (chaptersByNum.has(0) && !idx.existingChapterPagesMap.has('num:0')) {
      startExpectedNum = 0;
    } else if (idx.maxSeq === 0 && !chaptersByNum.has(1) && minFoundNum > 1 && minFoundNum <= 30) {
      // На источнике нумерация начинается не с 1-й главы — стартуем с реальной первой доступной главы
      startExpectedNum = minFoundNum;
    }
    const maxChapterCheck = Math.max(remoteTotalChapters, idx.maxSeq + batchLimit, startExpectedNum + batchLimit, 1);

    let downloadedCount = 0;
    let skippedCount = 0;
    const chapterErrors = [];
    let abortedByUser = false;
    let prevChapterUrl = chaptersByNum.get(startExpectedNum)?.chapterUrl || chaptersByNum.get(1)?.chapterUrl || null;
    let stoppedAtMissingNum = null;

    for (let expectedNum = startExpectedNum; expectedNum <= maxChapterCheck; expectedNum++) {
      if (downloadedCount >= batchLimit) break;

      // Проверяем паузу/удаление задачи
      const checkRes = await pool.query('SELECT status FROM public.manga_hub_download_jobs WHERE id = $1', [job.id]);
      const curStatus = checkRes.rows[0]?.status;
      if (!curStatus || curStatus === 'paused') {
        abortedByUser = true;
        break;
      }

      const existingChap = idx.existingChapterPagesMap.get(`num:${expectedNum}`) || null;
      const existingPagesCount = existingChap ? existingChap.pagesCount : 0;
      const existingHasBadTitle = existingChap ? mangaHubIsBadChapterTitle(existingChap.title) : false;

      // Если глава уже загружена (>2 страниц) — при битом названии сразу чиним название, иначе пропускаем!
      // Если страниц <= 2 — считаем главу битой/недокачанной и перекачиваем заново!
      if (existingChap && existingPagesCount > 2) {
        if (existingHasBadTitle) {
          const fixedTitle = mangaHubCleanChapterTitle(existingChap.title, expectedNum);
          await mangaHubSaveChapterToDbAndSupabase(mangaRecord.id, mangaRecord.title, expectedNum, fixedTitle, existingChap.pages, parsed.source || job.source_name).catch(() => {});
          existingChap.title = fixedTitle;
        }
        skippedCount++;
        const knownRef = chaptersByNum.get(expectedNum);
        if (knownRef && knownRef.chapterUrl) {
          prevChapterUrl = knownRef.chapterUrl;
        } else {
          prevChapterUrl = mangaHubBuildSequentialChapterUrl(parsed.sourceUrl, prevChapterUrl, expectedNum) || prevChapterUrl;
        }
        if (skippedCount % 5 === 0 || expectedNum === idx.maxSeq) {
          await pool.query(
            `UPDATE public.manga_hub_download_jobs
             SET skipped_chapters = $2, current_chapter_label = $3, updated_at = NOW()
             WHERE id = $1`,
            [job.id, skippedCount, `Проверено по порядку: Глава ${expectedNum}`]
          );
        }
        continue;
      }

      // Ищем строго главу expectedNum (с подгрузкой нужной страницы пагинации ?page=N)
      const targetChap = await mangaHubFindNextSequentialChapter(parsed, chaptersByNum, expectedNum, prevChapterUrl, remoteTotalChapters, mangaRecord.id);
      if (!targetChap || !targetChap.chapterUrl) {
        // Если на самом источнике пропущена 1-2 главы (например после 43 сразу идёт 45, и 45 реально есть в списке) — не блокируем всю мангу навсегда!
        if (chaptersByNum.has(expectedNum + 1) || chaptersByNum.has(expectedNum + 2)) {
          console.warn(`[MangaHub SkipGap] «${mangaRecord.title}»: Глава ${expectedNum} отсутствует на источнике, но следующая найдена — продолжаем.`);
          skippedCount++;
          continue;
        }
        // Жёсткая остановка при большом разрыве (например 1 -> 311): НЕ перепрыгиваем!
        const sampleFound = Array.from(chaptersByNum.values()).slice(0, 4).map(c => `#${c.chapterNumber}:${c.chapterUrl}`).join(', ');
        console.warn(`[MangaHub Diag] ${mangaRecord.title} (${job.source_url}): не найдена Глава ${expectedNum}. prevUrl=${prevChapterUrl || 'null'}. Найдено глав=${chaptersByNum.size}. Примеры: ${sampleFound || 'нет'}`);
        stoppedAtMissingNum = expectedNum;
        break;
      }

      prevChapterUrl = targetChap.chapterUrl;
      const chTitle = targetChap.chapter || `Глава ${expectedNum}`;
      if (!mcityIsRussianChapter({ title: chTitle, lang: targetChap.lang })) {
        skippedCount++;
        continue;
      }

      const labelWithBot = botInfo ? `[Бот #${botInfo.botIndex}] ${chTitle}` : chTitle;
      await pool.query(
        `UPDATE public.manga_hub_download_jobs
         SET current_chapter_label = $2, current_page = 0, total_pages = 0, updated_at = NOW()
         WHERE id = $1`,
        [job.id, labelWithBot]
      );

      try {
        const rawPages = Array.isArray(targetChap._prefetchedPages) && targetChap._prefetchedPages.length > 0
          ? targetChap._prefetchedPages
          : await mangaHubExtractChapterPageImages(
              targetChap.chapterUrl,
              parsed.cover,
              targetChap._prefetchedHtml ? { html: targetChap._prefetchedHtml, finalUrl: targetChap._prefetchedFinalUrl } : null
            );

        console.log(`[MangaHub Pages] «${mangaRecord.title}» ${chTitle} (${targetChap.chapterUrl}): найдено страниц=${rawPages.length}${rawPages[0] ? ', пример=' + rawPages[0] : ''}`);
        if (!rawPages.length) {
          chapterErrors.push(`${chTitle}: страницы не найдены`);
          stoppedAtMissingNum = expectedNum;
          break;
        }

        await pool.query(
          `UPDATE public.manga_hub_download_jobs SET total_pages = $2, updated_at = NOW() WHERE id = $1`,
          [job.id, rawPages.length]
        );

        const storedPages = await mirrorPagesInParallel(
          rawPages,
          (p) => `${mangaRecord.id}_ch${expectedNum}_p${p + 1}`,
          targetChap.chapterUrl,
          {
            preferLinkBots: true,
            fixedBotSlot: botInfo ? botInfo.botSlot : null,
            pauseMs: 150,
            onProgress: (doneCount) =>
              pool.query(
                `UPDATE public.manga_hub_download_jobs SET current_page = $2, updated_at = NOW() WHERE id = $1`,
                [job.id, doneCount]
              ),
          }
        );

        if (!storedPages.length) {
          chapterErrors.push(`${chTitle}: не удалось загрузить страницы в Telegram`);
          stoppedAtMissingNum = expectedNum;
          break;
        }

        await mangaHubSaveChapterToDbAndSupabase(
          mangaRecord.id,
          mangaRecord.title,
          expectedNum,
          chTitle,
          storedPages,
          parsed.source || job.source_name
        );

        // Запоминаем реальный URL скачанной главы, чтобы в следующем цикле перейти с неё на следующую
        await pool.query(
          `INSERT INTO public.manga_hub_chapter_links (manga_id, chapter_key, chapter_label, chapter_number, source_name, source_url, chapter_url, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           ON CONFLICT (manga_id, chapter_key, chapter_url) DO UPDATE SET last_seen_at = NOW()`,
          [String(mangaRecord.id), `n:${expectedNum}`, chTitle, expectedNum, parsed.source || job.source_name || '', job.source_url, targetChap.chapterUrl]
        ).catch(() => {});

        idx.existingNumbers.add(expectedNum);
        const savedInfo = { chapterNumber: expectedNum, title: chTitle, pages: storedPages, pagesCount: storedPages.length };
        idx.existingChapterPagesMap.set(`num:${expectedNum}`, savedInfo);
        if (expectedNum > idx.maxSeq) idx.maxSeq = expectedNum;

        downloadedCount++;
        await pool.query(
          `UPDATE public.manga_hub_download_jobs
           SET downloaded_chapters = $2, skipped_chapters = $3, updated_at = NOW()
           WHERE id = $1`,
          [job.id, downloadedCount, skippedCount]
        );

        await ymSleep(550);
      } catch (chErr) {
        chapterErrors.push(`${chTitle}: ${chErr.message || chErr}`);
        // Не перепрыгиваем через упавшую главу — остановимся, чтобы следующий цикл докачал её по порядку
        stoppedAtMissingNum = expectedNum;
        break;
      }
    }

    if (!abortedByUser) {
      let note = chapterErrors.length ? chapterErrors.slice(0, 4).join(' | ') : '';
      if (stoppedAtMissingNum && remoteTotalChapters > stoppedAtMissingNum && !note) {
        note = `Остановлено на главе ${stoppedAtMissingNum} (пропуск глав заблокирован)`;
      } else if (downloadedCount >= batchLimit && idx.maxSeq < remoteTotalChapters && !note) {
        note = `Загружена порция ${downloadedCount} гл. (до гл. ${idx.maxSeq}). Следующая порция по расписанию.`;
      }
      const finalStatus = (downloadedCount === 0 && (chapterErrors.length > 0 || (stoppedAtMissingNum && remoteTotalChapters > 0 && skippedCount === 0))) ? 'error' : 'done';
      console.log(`[MangaHub Job Done] «${mangaRecord.title}»: status=${finalStatus}, downloaded=${downloadedCount}, skipped=${skippedCount}, stoppedAt=${stoppedAtMissingNum || 'none'}, note=${note || 'ok'}`);
      await pool.query(
        `UPDATE public.manga_hub_download_jobs
         SET status = $2, downloaded_chapters = $3, skipped_chapters = $4,
             current_chapter_label = '', last_error = $5, finished_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [job.id, finalStatus, downloadedCount, skippedCount, note ? note.slice(0, 1500) : null]
      );
      const isCompletedNow = mangaHubIsCompletedStatus(mangaRecord.status || parsed.status);
      const allCompletedChaptersLoaded = isCompletedNow && !stoppedAtMissingNum && (remoteTotalChapters === 0 || idx.maxSeq >= remoteTotalChapters);
      if (allCompletedChaptersLoaded && !note) {
        note = 'Статус «Завершён» — все главы загружены, автообновление отключено.';
      }
      await pool.query(
        `UPDATE public.manga_hub_tracked
         SET known_chapters = CASE WHEN $2 > 0 THEN $2 ELSE known_chapters END,
             manga_status = $4,
             auto_sync = CASE WHEN $5::boolean THEN FALSE ELSE auto_sync END,
             last_synced_at = NOW(), last_error = $3, updated_at = NOW()
         WHERE manga_id = $1`,
        [mangaRecord.id, remoteTotalChapters, note ? note.slice(0, 1000) : null, mangaRecord.status || parsed.status || 'Онгоинг', allCompletedChaptersLoaded]
      ).catch(() => {});
    }
  } catch (jobErr) {
    console.error(`[MangaHub Download Job ${job.id}]:`, jobErr.message || jobErr);
    await pool.query(
      `UPDATE public.manga_hub_download_jobs
       SET status = 'error', last_error = $2, finished_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [job.id, String(jobErr.message || jobErr).slice(0, 1500)]
    );
  } finally {
    releaseLinkDownloadBot(job.id);
    mangaHubActiveJobIds.delete(job.id);
    mangaHubDownloadWorkerActive = mangaHubActiveJobIds.size > 0;
    if (mangaHubCurrentJobId === job.id) {
      mangaHubCurrentJobId = Array.from(mangaHubActiveJobIds)[0] || null;
    }
    // Сразу подхватываем следующую задачу из очереди в освободившийся слот
    setTimeout(() => { mangaHubProcessNextDownloadJob().catch(() => {}); }, 250);
  }
}

let mangaHubBootRecovered = false;

async function mangaHubProcessNextDownloadJob() {
  try {
    await ensureMangaHubTables();
    await ensureVkMangaAndChaptersSchema();

    // При первом запуске после рестарта Render сразу сбрасываем осиротевшие 'downloading' задачи в 'queued'
    if (!mangaHubBootRecovered && mangaHubActiveJobIds.size === 0) {
      mangaHubBootRecovered = true;
      const rec = await pool.query(
        `UPDATE public.manga_hub_download_jobs
         SET status = 'queued', updated_at = NOW()
         WHERE status = 'downloading'
         RETURNING id, title`
      ).catch(() => ({ rows: [] }));
      if (rec.rows && rec.rows.length > 0) {
        console.log(`[MangaHub Boot] Восстановлено зависших задач после перезапуска: ${rec.rows.length} (${rec.rows.map(r => r.title).join(', ')})`);
      }
    } else if (mangaHubActiveJobIds.size === 0) {
      await pool.query(
        `UPDATE public.manga_hub_download_jobs
         SET status = 'queued', updated_at = NOW()
         WHERE status = 'downloading' AND updated_at < NOW() - INTERVAL '10 minutes'`
      ).catch(() => {});
    }

    // Заполняем параллельные слоты загрузки по числу выделенных ботов (#4, #5, #6): 1 бот = 1 отдельный тайтл
    const linkBotsCount = Math.max(1, getLinkDownloadBots().length);
    const effectiveConcurrency = Math.min(MANGA_HUB_CONCURRENCY, linkBotsCount);
    while (mangaHubActiveJobIds.size < effectiveConcurrency) {
      // Проверяем, есть ли свободный бот среди #4-#5-#6 до захвата задачи из БД
      const hasFreeBot = getLinkDownloadBots().some((b) => !mangaHubBusyLinkBots.has(b.botIndex));
      if (!hasFreeBot) break;

      const claimRes = await pool.query(
        `UPDATE public.manga_hub_download_jobs
         SET status = 'downloading', started_at = COALESCE(started_at, NOW()), last_error = NULL, updated_at = NOW()
         WHERE id = (
           SELECT id FROM public.manga_hub_download_jobs
           WHERE status = 'queued'
           ORDER BY priority DESC, created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`
      );
      const job = claimRes.rows[0];
      if (!job) break;
      const assignedBot = acquireLinkDownloadBot(job.id);
      if (!assignedBot) {
        // Редкий случай гонки — возвращаем задачу в очередь
        await pool.query(
          `UPDATE public.manga_hub_download_jobs SET status = 'queued', updated_at = NOW() WHERE id = $1`,
          [job.id]
        ).catch(() => {});
        break;
      }
      console.log(`[MangaHub Job Start] ${job.id} | Бот #${assignedBot.botIndex} | «${job.title}» | ${job.source_url}`);
      mangaHubRunSingleDownloadJob(job, assignedBot).catch(err => console.error('[MangaHub slot error]:', err.message || err));
    }
  } catch (err) {
    console.error('[MangaHub Download Worker]:', err.message || err);
  }
}

// ============================================================================
// АВТООБНОВЛЕНИЕ И ПРОВЕРКА ЦЕЛОСТНОСТИ ГЛАВ КАЖДЫЕ 3 ЧАСА (С 1-Й МАНГИ ПО ПОРЯДКУ)
// ============================================================================
async function mangaHubAutoSyncTrackedMangas() {
  if (mangaHubAutoSyncRunning) return { skipped: true, checked: 0, queued: 0 };
  mangaHubAutoSyncRunning = true;
  mangaHubLastAutoSyncAt = new Date().toISOString();

  let checked = 0;
  let queued = 0;
  let skippedCompleted = 0;
  const errors = [];

  try {
    await ensureMangaHubTables();
    // Цикл всегда начинается с первой манги по порядку добавления
    const { rows: tracked } = await pool.query(
      `SELECT t.*, m.status AS db_manga_status
       FROM public.manga_hub_tracked t
       LEFT JOIN public.mangas m ON m.id::text = t.manga_id::text
       WHERE t.auto_sync = TRUE
       ORDER BY t.manga_id ASC
       LIMIT 120`
    );

    for (const row of tracked) {
      checked++;
      try {
        // Если в БД манга уже помечена как Завершён — проверяем, все ли главы скачаны
        const currentStatus = row.db_manga_status || row.manga_status || 'Онгоинг';

        const { rows: localChaps } = await pool.query(
          'SELECT chapter_number, title, pages FROM public.chapters WHERE manga_id = $1 ORDER BY chapter_number ASC',
          [String(row.manga_id)]
        );
        const byNum = new Map();
        let maxLocalNum = 0;
        let hasBrokenChapter = false;
        for (const lc of localChaps) {
          const n = Math.floor(Number(lc.chapter_number || 0));
          let pArr = lc.pages;
          if (typeof pArr === 'string') { try { pArr = JSON.parse(pArr); } catch { pArr = []; } }
          const pCnt = Array.isArray(pArr) ? pArr.filter(Boolean).length : 0;
          if (n >= 1) {
            byNum.set(n, pCnt);
            if (n > maxLocalNum) maxLocalNum = n;
            if (pCnt <= 2 || mangaHubIsBadChapterTitle(lc.title)) hasBrokenChapter = true;
          }
        }

        let hasGapOrEmpty = hasBrokenChapter;
        for (let n = 1; n <= maxLocalNum; n++) {
          if (!byNum.has(n) || byNum.get(n) <= 2) {
            hasGapOrEmpty = true;
            break;
          }
        }

        // Если статус уже Завершён и локально нет пропусков/битых глав и количество >= известного — ОТКЛЮЧАЕМ автообновление!
        if (mangaHubIsCompletedStatus(currentStatus) && !hasGapOrEmpty && maxLocalNum >= Number(row.known_chapters || 0) && maxLocalNum > 0) {
          skippedCompleted++;
          await pool.query(
            `UPDATE public.manga_hub_tracked
             SET auto_sync = FALSE, manga_status = 'Завершён', last_synced_at = NOW(), last_error = NULL, updated_at = NOW()
             WHERE manga_id = $1`,
            [row.manga_id]
          ).catch(() => {});
          continue;
        }

        // Поддержка автосинхронизации для Telegram-каналов и VK-сообществ
        if (/^https?:\/\/(?:(?:[a-z0-9-]+\.)*t\.me|telegram\.me|(?:[a-z0-9-]+\.)*vk\.(?:com|ru))\//i.test(String(row.source_url || ''))) {
          if (!mangaHubIsCompletedStatus(currentStatus)) {
            await mangaHubRunSocialImport({
              url: row.source_url,
              mangaId: row.manga_id,
              mangaTitle: row.title,
              mangaStatus: currentStatus,
              autoSync: true,
              maxChapters: 10,
            }).catch(e => { errors.push(`${row.title}: ${e.message || e}`); });
          }
          continue;
        }

        const fetched = await mangaHubFetchHtml(row.source_url);
        let parsed = mangaHubExtractMangaFromPage(fetched.html, fetched.url, row.source_name);
        if ((!parsed || !parsed.chapters || parsed.chapters.length === 0) && !fetched.viaBrowserProxy && BROWSER_PROXY_URL) {
          try {
            const proxied = await fetchHtmlViaBrowserProxy(row.source_url, { scroll: true, priority: 10 });
            if (proxied && proxied.html) {
              const p2 = mangaHubExtractMangaFromPage(proxied.html, proxied.url || row.source_url, row.source_name);
              if (p2 && (!parsed || (p2.chapters?.length || 0) > (parsed.chapters?.length || 0))) {
                parsed = p2;
              }
            }
          } catch (_) {}
        }
        if (!parsed) continue;
        const remoteStatus = parsed.status || currentStatus || 'Онгоинг';
        const remoteCount = Math.max((Number(parsed.totalChapters || 0) <= 5000 ? Number(parsed.totalChapters || 0) : 0), (parsed.chapters || []).length);

        // Обновляем статус в таблице mangas, если он изменился на источнике (например, стал Завершён / Заморожен)
        if (remoteStatus && remoteStatus !== currentStatus) {
          await pool.query('UPDATE public.mangas SET status = $2 WHERE id::text = $1', [String(row.manga_id), remoteStatus]).catch(() => {});
          await syncMangaAndChapterToSupabaseGateway({ id: String(row.manga_id), status: remoteStatus, _partialUpdate: true }, null);
        }

        // Если на источнике статус "Завершён" и все главы уже скачаны без битых — больше НЕ обновляем!
        if (mangaHubIsCompletedStatus(remoteStatus) && !hasGapOrEmpty && maxLocalNum >= remoteCount) {
          skippedCompleted++;
          await pool.query(
            `UPDATE public.manga_hub_tracked
             SET known_chapters = CASE WHEN $2 > 0 THEN $2 ELSE known_chapters END,
                 manga_status = 'Завершён', auto_sync = FALSE,
                 last_synced_at = NOW(), last_error = NULL, updated_at = NOW()
             WHERE manga_id = $1`,
            [row.manga_id, remoteCount]
          );
          continue;
        }

        // Если есть пропуск/битая глава ИЛИ на источнике есть новые главы — ставим в очередь
        if (hasGapOrEmpty || remoteCount > maxLocalNum) {
          const enq = await mangaHubEnqueueDownloadJob(
            {
              sourceUrl: row.source_url,
              sourceName: row.source_name,
              title: row.title,
              cover: row.cover || parsed.cover,
              mangaStatus: remoteStatus,
              totalChapters: remoteCount,
              mangaId: row.manga_id,
              autoSync: !mangaHubIsCompletedStatus(remoteStatus),
            },
            { isAutoUpdate: true }
          );
          if (!enq.alreadyQueued) queued++;
        }

        await pool.query(
          `UPDATE public.manga_hub_tracked
           SET known_chapters = CASE WHEN $2 > 0 THEN $2 ELSE known_chapters END, manga_status = $3,
               last_synced_at = NOW(), last_error = NULL, updated_at = NOW()
           WHERE manga_id = $1`,
          [row.manga_id, remoteCount, remoteStatus]
        );
      } catch (e) {
        errors.push(`${row.title}: ${e.message || e}`);
        await pool.query(
          `UPDATE public.manga_hub_tracked SET last_synced_at = NOW(), last_error = $2, updated_at = NOW() WHERE manga_id = $1`,
          [row.manga_id, String(e.message || e).slice(0, 1000)]
        ).catch(() => {});
      }
      await ymSleep(600);
    }
  } finally {
    mangaHubAutoSyncRunning = false;
  }

  return { checked, queued, skippedCompleted, errors, checkedAt: mangaHubLastAutoSyncAt };
}

// ============================================================================
// HTTP-МАРШРУТЫ MCITY MANGA HUB
// ============================================================================

// 0. Безопасный прокси обложек для каталога (обходит Referer/hotlink-блокировки Yamiko, MangaShi, MangaHub)
app.get('/api/manga-hub/cover-proxy', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    const safeUrl = mangaHubSafeExternalUrl(rawUrl);
    if (!safeUrl) return res.status(400).end();
    const u = new URL(safeUrl);
    const ref = u.hostname.includes('yamiko')
      ? 'https://yamiko.me/'
      : u.hostname.includes('mangashi')
        ? 'https://mangashi.org/'
        : u.hostname.includes('mangahub')
          ? 'https://mangahub.ru/'
          : u.hostname.includes('mangabuff')
            ? 'https://mangabuff.ru/'
            : `${u.origin}/`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const upstream = await fetch(safeUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Referer': ref,
        },
      });
      if (!upstream.ok) return res.status(404).end();
      const ct = String(upstream.headers.get('content-type') || '').toLowerCase();
      if (!ct.startsWith('image/')) return res.status(415).end();
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    } finally {
      clearTimeout(timer);
    }
  } catch (_) {
    return res.status(404).end();
  }
});

// 1. Витрина каталога со всех 3 сайтов (обложка, название, точное кол-во глав, статус, скачать)
app.get('/api/manga-hub/catalog', async (req, res) => {
  try {
    await ensureMangaHubTables();
    await ensureVkMangaAndChaptersSchema();
    const sourceFilter = String(req.query.source || 'all').trim().toLowerCase();
    const page = Math.max(1, Math.min(50, Number(req.query.page) || 1));
    const query = mangaHubNormalizeText(req.query.query || '');
    const forceRefresh = String(req.query.refresh || '0') === '1';

    // Автоматически вычищаем старые битые/мусорные записи из кэша каталога (вроде 129 карточек «Фильтр»)
    await pool.query(`
      DELETE FROM public.manga_hub_catalog
      WHERE lower(trim(title)) IN ('фильтр', 'фильтры', 'сортировка', 'каталог', 'поиск', 'жанры', 'теги', 'главная', 'меню', 'все')
         OR title IN (
           SELECT title FROM public.manga_hub_catalog GROUP BY title HAVING COUNT(*) > 4
         )
    `).catch(() => {});

    await mangaHubSeedDefaultSources();
    const { rows: dbSourceRows } = await pool.query('SELECT * FROM public.manga_hub_sources WHERE enabled = TRUE ORDER BY priority ASC, name ASC').catch(() => ({ rows: [] }));

    let targetEntries = [];
    if (sourceFilter === 'all') {
      if (dbSourceRows.length > 0) {
        targetEntries = dbSourceRows.map((s) => ({ key: s.name || s.url, url: s.url }));
      } else {
        targetEntries = [
          { key: 'mangashi', url: 'https://mangashi.org/manga' },
          { key: 'mangahub', url: 'https://mangahub.ru/explore' },
          { key: 'yamiko', url: 'https://yamiko.me/catalog' },
          { key: 'mangabuff', url: 'https://mangabuff.ru/manga' },
        ];
      }
    } else {
      const matchedDb = dbSourceRows.find((s) =>
        String(s.id || '').toLowerCase() === sourceFilter ||
        String(s.name || '').toLowerCase().includes(sourceFilter) ||
        String(s.url || '').toLowerCase().includes(sourceFilter)
      );
      targetEntries = [{ key: matchedDb ? (matchedDb.name || matchedDb.url) : sourceFilter, url: matchedDb ? matchedDb.url : '' }];
    }

    const liveItems = [];
    const errors = [];

    if (forceRefresh || query || page >= 1) {
      for (const srcEntry of targetEntries) {
        const srcKey = srcEntry.key;
        const urls = mangaHubCatalogPageUrlsForSource(srcKey, page, query, srcEntry.url);
        let gotForSource = false;
        for (const pageUrl of urls) {
          if (gotForSource) break;
          try {
            const fetched = await mangaHubFetchHtml(pageUrl);
            const cards = mangaHubExtractCatalogCards(fetched.html, fetched.url, mangaHubDetectSourceName(fetched.url));
            if (cards.length > 0) {
              gotForSource = true;
              for (const card of cards) {
                liveItems.push(card);
              }
            }
          } catch (e) {
            errors.push(`${srcKey} (${pageUrl}): ${e.message || e}`);
          }
        }
      }
    }

    // Подтягиваем кэшированные точные данные (total_chapters и cover) из БД для liveItems, чтобы не пересканировать уже обогащённые
    if (liveItems.length > 0) {
      const liveUrls = liveItems.map(c => c.sourceUrl);
      const cachedRes = await pool.query(
        'SELECT source_url, cover, total_chapters, manga_status FROM public.manga_hub_catalog WHERE source_url = ANY($1::text[])',
        [liveUrls]
      ).catch(() => ({ rows: [] }));
      const cachedMap = new Map(cachedRes.rows.map(r => [r.source_url, r]));
      for (const card of liveItems) {
        const cached = cachedMap.get(card.sourceUrl);
        if (cached) {
          if (!card.cover && cached.cover) card.cover = cached.cover;
          if (!card.totalChapters && Number(cached.total_chapters || 0) > 0) {
            card.totalChapters = Number(cached.total_chapters);
          }
          if ((!card.mangaStatus || card.mangaStatus === 'Онгоинг') && cached.manga_status) {
            card.mangaStatus = cached.manga_status;
          }
        }
      }

      // Параллельно дообогащаем карточки, у которых не было числа глав или обложки на странице каталога
      await mangaHubEnrichCatalogCards(liveItems, 24);

      for (const card of liveItems) {
        await mangaHubUpsertCatalogCard(card).catch(() => {});
      }
    }

    // Из БД подмешиваем записи только если это поиск ИЛИ живой запрос вернул пусто
    let dbRows = [];
    if (query || liveItems.length === 0) {
      const params = [];
      const where = [];
      if (sourceFilter !== 'all') {
        params.push(`%${sourceFilter}%`);
        where.push(`lower(source_name) LIKE $${params.length}`);
      }
      if (query) {
        params.push(`%${query.toLowerCase()}%`);
        where.push(`lower(title) LIKE $${params.length}`);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const dbCat = await pool.query(
        `SELECT * FROM public.manga_hub_catalog ${whereSql} ORDER BY updated_at DESC LIMIT 120`,
        params
      );
      dbRows = dbCat.rows || [];
    }

    // Обогащаем статусом «уже на сайте» (включая локальную обложку как запасную) и статусом в очереди закачки
    const { rows: localMangas } = await pool.query('SELECT id, title, cover, chapters_count FROM public.mangas');
    const localByNorm = new Map();
    for (const m of localMangas) {
      const k = ymNormalizeMangaTitleKey(m.title);
      if (k) localByNorm.set(k, m);
    }

    const { rows: activeJobs } = await pool.query(
      `SELECT id, source_url, status, downloaded_chapters, total_chapters
       FROM public.manga_hub_download_jobs
       WHERE status IN ('queued', 'downloading', 'paused')`
    );
    const jobByUrl = new Map(activeJobs.map(j => [j.source_url, j]));

    const mergedMap = new Map();
    const pushItem = (raw) => {
      const url = raw.source_url || raw.sourceUrl || raw.url;
      if (!url || mergedMap.has(url)) return;
      const title = raw.title || '';
      if (mangaHubIsBadCatalogTitle(title)) return;
      const local = localByNorm.get(ymNormalizeMangaTitleKey(title)) || null;
      const activeJob = jobByUrl.get(url) || null;
      const localCount = local ? Number(local.chapters_count || 0) : 0;
      const remoteCount = Number(raw.total_chapters ?? raw.totalChapters ?? 0);
      mergedMap.set(url, {
        sourceUrl: url,
        sourceName: raw.source_name || raw.sourceName || mangaHubDetectSourceName(url),
        title,
        cover: raw.cover || (local && local.cover ? local.cover : ''),
        totalChapters: Math.max(remoteCount, localCount),
        mangaStatus: raw.manga_status || raw.mangaStatus || 'Онгоинг',
        description: raw.description || '',
        author: raw.author || '',
        localMangaId: local ? String(local.id) : (raw.manga_id || null),
        localChaptersCount: localCount,
        activeJob: activeJob || null,
      });
    };

    liveItems.forEach(pushItem);
    dbRows.forEach(pushItem);

    let items = Array.from(mergedMap.values()).filter(it =>
      mcityIsRussianManga({ title: it.title, description: it.description }, it.localChaptersCount || 0)
    );
    if (query) {
      const qk = mangaHubNormalizeKey(query);
      items = items.filter(it => mangaHubNormalizeKey(it.title).includes(qk));
    }

    return res.json({
      success: true,
      page,
      source: sourceFilter,
      items: items.slice(0, 120),
      errors,
    });
  } catch (err) {
    console.error('GET /api/manga-hub/catalog:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки каталога источников' });
  }
});

// 2. Список задач очереди закачки и статус воркера
app.get('/api/manga-hub/downloads', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    const jobsRes = await pool.query(
      `SELECT * FROM public.manga_hub_download_jobs
       ORDER BY
         CASE status WHEN 'downloading' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 WHEN 'error' THEN 3 ELSE 4 END,
         priority DESC, created_at ASC
       LIMIT 120`
    );
    const trackedRes = await pool.query(
      `SELECT t.*, COALESCE((SELECT COUNT(*)::int FROM public.chapters c WHERE c.manga_id = t.manga_id), 0) AS local_chapters
       FROM public.manga_hub_tracked t
       ORDER BY t.updated_at DESC
       LIMIT 150`
    );
    return res.json({
      success: true,
      workerActive: mangaHubDownloadWorkerActive,
      currentJobId: mangaHubCurrentJobId,
      autoSyncRunning: mangaHubAutoSyncRunning,
      lastAutoSyncAt: mangaHubLastAutoSyncAt,
      jobs: jobsRes.rows,
      tracked: trackedRes.rows,
    });
  } catch (err) {
    console.error('GET /api/manga-hub/downloads:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки очереди' });
  }
});

// 3. Поставить одну или несколько манг в очередь закачки
app.post('/api/manga-hub/downloads/enqueue', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const rawItems = Array.isArray(req.body?.items)
      ? req.body.items
      : (req.body?.sourceUrl || req.body?.url ? [req.body] : []);
    if (!rawItems.length) {
      return res.status(400).json({ success: false, error: 'Не переданы манги для закачки' });
    }
    const jobs = [];
    const createdMangas = [];
    const errors = [];
    for (const item of rawItems.slice(0, 50)) {
      try {
        const result = await mangaHubEnqueueDownloadJob(item);
        jobs.push(result.job);
        if (result.manga) createdMangas.push(result.manga);
      } catch (e) {
        errors.push(`${item?.title || item?.sourceUrl || 'Манга'}: ${e.message || e}`);
      }
    }
    return res.json({ success: true, queuedCount: jobs.length, jobs, mangas: createdMangas, errors });
  } catch (err) {
    console.error('POST /api/manga-hub/downloads/enqueue:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка постановки в очередь' });
  }
});

// 4. Управление задачей очереди (pause / resume / retry / priority_up / priority_down)
app.patch('/api/manga-hub/downloads/:jobId', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const jobId = String(req.params.jobId || '').trim();
    const action = String(req.body?.action || '').trim().toLowerCase();
    if (!jobId) return res.status(400).json({ success: false, error: 'Missing jobId' });

    if (action === 'pause') {
      await pool.query(`UPDATE public.manga_hub_download_jobs SET status = 'paused', updated_at = NOW() WHERE id = $1`, [jobId]);
    } else if (action === 'resume' || action === 'retry') {
      await pool.query(`UPDATE public.manga_hub_download_jobs SET status = 'queued', last_error = NULL, updated_at = NOW() WHERE id = $1`, [jobId]);
      setTimeout(() => { mangaHubProcessNextDownloadJob().catch(() => {}); }, 200);
    } else if (action === 'priority_up') {
      await pool.query(`UPDATE public.manga_hub_download_jobs SET priority = priority + 10, updated_at = NOW() WHERE id = $1`, [jobId]);
    } else if (action === 'priority_down') {
      await pool.query(`UPDATE public.manga_hub_download_jobs SET priority = priority - 10, updated_at = NOW() WHERE id = $1`, [jobId]);
    } else {
      return res.status(400).json({ success: false, error: 'Неизвестное действие' });
    }
    const q = await pool.query('SELECT * FROM public.manga_hub_download_jobs WHERE id = $1', [jobId]);
    return res.json({ success: true, job: q.rows[0] || null });
  } catch (err) {
    console.error('PATCH /api/manga-hub/downloads/:jobId:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка управления очередью' });
  }
});

app.delete('/api/manga-hub/downloads/:jobId', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const jobId = String(req.params.jobId || '').trim();
    await pool.query('DELETE FROM public.manga_hub_download_jobs WHERE id = $1', [jobId]);
    return res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/manga-hub/downloads/:jobId:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка удаления задачи' });
  }
});

app.post('/api/manga-hub/downloads/clear-done', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    await pool.query(`DELETE FROM public.manga_hub_download_jobs WHERE status IN ('done', 'error')`);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Управление автообновлением глав отслеживаемых манг
app.get('/api/manga-hub/tracked', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    const q = await pool.query(
      `SELECT t.*, COALESCE((SELECT COUNT(*)::int FROM public.chapters c WHERE c.manga_id = t.manga_id), 0) AS local_chapters
       FROM public.manga_hub_tracked t
       ORDER BY t.updated_at DESC LIMIT 200`
    );
    return res.json({ success: true, tracked: q.rows, lastAutoSyncAt: mangaHubLastAutoSyncAt, running: mangaHubAutoSyncRunning });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/manga-hub/tracked/:mangaId', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const mangaId = String(req.params.mangaId || '').trim();
    const autoSync = Boolean(req.body?.autoSync ?? req.body?.auto_sync);
    await pool.query(
      'UPDATE public.manga_hub_tracked SET auto_sync = $2, updated_at = NOW() WHERE manga_id = $1',
      [mangaId, autoSync]
    );
    return res.json({ success: true, mangaId, autoSync });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/manga-hub/tracked/:mangaId', async (req, res) => {
  try {
    await ensureMangaHubTables();
    await pool.query('DELETE FROM public.manga_hub_tracked WHERE manga_id = $1', [String(req.params.mangaId || '')]);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/manga-hub/tracked/check-now', async (_req, res) => {
  try {
    const report = await mangaHubAutoSyncTrackedMangas();
    return res.json({ success: true, ...report });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Ошибка проверки новых глав' });
  }
});

// 6. Совместимость со старыми маршрутами Manga Hub (sources, test-sources, overview, queue, scan-now, search, import-selected)
app.get('/api/manga-hub/sources', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    await mangaHubSeedDefaultSources();
    const q = await pool.query('SELECT * FROM public.manga_hub_sources ORDER BY priority ASC, name ASC');
    res.json({ success: true, sources: q.rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

let mangaHubSourceAutoImportRunning = false;
let mangaHubSourceAutoImportLastAt = null;

async function mangaHubAutoImportFromSources(targetSourceId = null) {
  if (mangaHubSourceAutoImportRunning) {
    return { skipped: true, scannedSources: 0, queuedTitles: 0, errors: [] };
  }
  mangaHubSourceAutoImportRunning = true;
  mangaHubSourceAutoImportLastAt = new Date().toISOString();
  let scannedSources = 0;
  let queuedTitles = 0;
  const errors = [];

  try {
    await ensureMangaHubTables();
    await mangaHubSeedDefaultSources();
    const q = targetSourceId
      ? await pool.query('SELECT * FROM public.manga_hub_sources WHERE id = $1 LIMIT 1', [String(targetSourceId)])
      : await pool.query('SELECT * FROM public.manga_hub_sources WHERE enabled = TRUE AND auto_import = TRUE ORDER BY priority ASC, name ASC');

    const { rows: existingJobs } = await pool.query(
      `SELECT source_url FROM public.manga_hub_download_jobs WHERE status IN ('queued', 'downloading', 'paused')`
    );
    const activeUrlSet = new Set(existingJobs.map((r) => String(r.source_url || '').toLowerCase()));

    const { rows: trackedRows } = await pool.query('SELECT source_url FROM public.manga_hub_tracked');
    const trackedUrlSet = new Set(trackedRows.map((r) => String(r.source_url || '').toLowerCase()));

    for (const src of q.rows) {
      scannedSources++;
      const maxPerRun = Math.max(1, Math.min(20, Number(src.max_per_run) || 3));
      let addedForSource = 0;
      let srcErr = null;

      try {
        const pages = await mangaHubGetSourcePages(src);
        const discovered = [];
        const seenCards = new Set();

        for (const pageUrl of pages.slice(0, 2)) {
          if (discovered.length >= maxPerRun * 4) break;
          try {
            const fetched = await mangaHubFetchHtml(pageUrl);
            const cards = mangaHubExtractCatalogCards(fetched.html, fetched.url, src.name || mangaHubDetectSourceName(fetched.url));
            for (const c of cards) {
              const key = String(c.sourceUrl || '').toLowerCase();
              if (!key || seenCards.has(key)) continue;
              seenCards.add(key);
              if (mcityIsRussianManga({ title: c.title, description: c.description }, 0)) {
                discovered.push(c);
              }
            }
          } catch (pErr) {
            srcErr = pErr.message || String(pErr);
          }
        }

        for (const card of discovered) {
          if (addedForSource >= maxPerRun) break;
          const lowerUrl = String(card.sourceUrl || '').toLowerCase();
          if (activeUrlSet.has(lowerUrl) || trackedUrlSet.has(lowerUrl)) continue;
          try {
            const enq = await mangaHubEnqueueDownloadJob(
              {
                sourceUrl: card.sourceUrl,
                sourceName: src.name || card.sourceName,
                title: card.title,
                cover: card.cover,
                mangaStatus: card.mangaStatus,
                totalChapters: card.totalChapters,
                autoSync: true,
              },
              { isAutoUpdate: true }
            );
            activeUrlSet.add(lowerUrl);
            if (!enq.alreadyQueued) {
              addedForSource++;
              queuedTitles++;
            }
          } catch (e) {
            errors.push(`${src.name} (${card.title}): ${e.message || e}`);
          }
        }
      } catch (e) {
        srcErr = e.message || String(e);
        errors.push(`${src.name}: ${srcErr}`);
      }

      await pool.query(
        'UPDATE public.manga_hub_sources SET last_scanned_at = NOW(), last_error = $2, updated_at = NOW() WHERE id = $1',
        [src.id, srcErr ? String(srcErr).slice(0, 500) : null]
      ).catch(() => {});
    }
  } finally {
    mangaHubSourceAutoImportRunning = false;
  }

  return { scannedSources, queuedTitles, errors, ranAt: mangaHubSourceAutoImportLastAt };
}

app.put('/api/manga-hub/sources', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const list = Array.isArray(req.body?.sources) ? req.body.sources : [];
    for (const x of list.slice(0, 50)) {
      const url = mangaHubSafeUrl(x.url);
      if (!url) continue;
      const autoImport = Boolean(x.autoImport ?? x.auto_import ?? false);
      const maxPerRun = Math.max(1, Math.min(20, Number(x.maxPerRun ?? x.max_per_run) || 3));
      await pool.query(
        `INSERT INTO public.manga_hub_sources(id,name,url,enabled,priority,scan_interval_minutes,auto_import,max_per_run)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT(url) DO UPDATE SET
           name=EXCLUDED.name, enabled=EXCLUDED.enabled, priority=EXCLUDED.priority,
           scan_interval_minutes=EXCLUDED.scan_interval_minutes,
           auto_import=EXCLUDED.auto_import, max_per_run=EXCLUDED.max_per_run, updated_at=NOW()`,
        [
          mangaHubSourceId(url),
          mangaHubNormalizeText(x.name) || new URL(url).hostname,
          url,
          x.enabled !== false,
          Number(x.priority) || 50,
          Math.max(15, Math.min(10080, Number(x.scanIntervalMinutes || x.scan_interval_minutes) || 60)),
          autoImport,
          maxPerRun,
        ]
      );
    }
    const q = await pool.query('SELECT * FROM public.manga_hub_sources ORDER BY priority ASC, name ASC');
    res.json({ success: true, sources: q.rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/manga-hub/sources', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const body = req.body || {};
    const url = mangaHubSafeUrl(body.url);
    if (!url) return res.status(400).json({ success: false, error: 'Укажите корректный публичный http/https URL сайта' });
    const name = mangaHubNormalizeText(body.name) || new URL(url).hostname;
    const enabled = body.enabled !== false;
    const autoImport = Boolean(body.autoImport ?? body.auto_import ?? true);
    const maxPerRun = Math.max(1, Math.min(20, Number(body.maxPerRun ?? body.max_per_run) || 3));
    const interval = Math.max(15, Math.min(10080, Number(body.scanIntervalMinutes || body.scan_interval_minutes) || 180));
    const id = mangaHubSourceId(url);
    await pool.query(
      `INSERT INTO public.manga_hub_sources(id,name,url,enabled,priority,scan_interval_minutes,auto_import,max_per_run)
       VALUES($1,$2,$3,$4,20,$5,$6,$7)
       ON CONFLICT(url) DO UPDATE SET
         name=EXCLUDED.name, enabled=EXCLUDED.enabled, scan_interval_minutes=EXCLUDED.scan_interval_minutes,
         auto_import=EXCLUDED.auto_import, max_per_run=EXCLUDED.max_per_run, updated_at=NOW()`,
      [id, name, url, enabled, interval, autoImport, maxPerRun]
    );
    const q = await pool.query('SELECT * FROM public.manga_hub_sources ORDER BY priority ASC, name ASC');
    return res.json({ success: true, id, sources: q.rows });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/manga-hub/sources/:id', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'Missing id' });
    await pool.query('DELETE FROM public.manga_hub_sources WHERE id = $1', [id]);
    const q = await pool.query('SELECT * FROM public.manga_hub_sources ORDER BY priority ASC, name ASC');
    return res.json({ success: true, sources: q.rows });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/manga-hub/sources/auto-import-now', async (req, res) => {
  try {
    const sourceId = req.body?.sourceId ? String(req.body.sourceId).trim() : null;
    const report = await mangaHubAutoImportFromSources(sourceId);
    return res.json({ success: true, ...report });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message || 'Ошибка автозагрузки с сайтов' });
  }
});

app.get('/api/manga-hub/test-sources', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    await mangaHubSeedDefaultSources();
    const sourceResult = await pool.query('SELECT * FROM public.manga_hub_sources ORDER BY priority ASC, name ASC');
    const checks = [];
    for (const source of sourceResult.rows) {
      if (!source.enabled) {
        checks.push({ name: source.name, url: source.url, enabled: false, ok: false, skipped: true, pagesChecked: 0, candidatesFound: 0, error: 'Источник отключён' });
        continue;
      }
      const pages = await mangaHubGetSourcePages(source);
      let pagesChecked = 0;
      let candidatesFound = 0;
      const errors = [];
      for (const pageUrl of pages.slice(0, 3)) {
        try {
          const fetched = await mangaHubFetchHtml(pageUrl);
          pagesChecked++;
          candidatesFound += mangaHubCandidateLinks(fetched.html, fetched.url).length;
        } catch (err) {
          errors.push(String(err && err.message ? err.message : err).slice(0, 250));
        }
      }
      checks.push({
        name: source.name, url: source.url, enabled: true,
        ok: pagesChecked > 0 && candidatesFound > 0,
        pagesChecked, candidatesFound,
        error: errors.length ? errors.join(' | ') : (candidatesFound ? null : 'Страницы доступны, но карточки не найдены.'),
      });
    }
    return res.json({ success: true, checkedAt: new Date().toISOString(), sources: checks });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Ошибка проверки источников' });
  }
});

// Диагностика парсера, страниц глав и очереди закачки:
// /api/manga-hub/debug?url=...&chapterUrl=...
app.get('/api/manga-hub/debug', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const testUrl = mangaHubSafeUrl(req.query.url || '');
    const testChapterUrl = mangaHubSafeUrl(req.query.chapterUrl || '');
    const jobsRes = await pool.query(
      `SELECT id, title, source_url, status, downloaded_chapters, skipped_chapters, total_chapters, current_chapter_label, current_page, total_pages, last_error, updated_at
       FROM public.manga_hub_download_jobs
       ORDER BY updated_at DESC LIMIT 12`
    );
    const trackedRes = await pool.query(
      `SELECT t.manga_id, t.title, t.source_url, t.known_chapters, t.auto_sync, t.last_synced_at, t.last_error,
              (SELECT COUNT(*)::int FROM public.chapters c WHERE c.manga_id::text = t.manga_id::text) AS db_chapters_count,
              (SELECT COUNT(*)::int FROM public.chapters c WHERE c.manga_id::text = t.manga_id::text AND jsonb_array_length(COALESCE(c.pages, '[]'::jsonb)) > 0) AS db_chapters_with_pages
       FROM public.manga_hub_tracked t
       ORDER BY t.updated_at DESC LIMIT 12`
    );

    let probe = null;
    if (testUrl) {
      try {
        const fetched = await mangaHubFetchHtml(testUrl);
        const $ = cheerio.load(fetched.html);
        const rawAnchorChapters = [];
        const paginationLinks = [];
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href') || '';
          const text = mangaHubNormalizeText($(el).text());
          if (/chapter|read|глав/i.test(`${href} ${text}`)) {
            rawAnchorChapters.push({ text: text.slice(0, 80), href: href.slice(0, 140) });
          }
          if (/page=|\/page\/|sort=|order=|tab=/i.test(href)) {
            paginationLinks.push({ text: text.slice(0, 40), href: href.slice(0, 140) });
          }
        });
        const parsed = mangaHubExtractMangaFromPage(fetched.html, fetched.url, mangaHubDetectSourceName(fetched.url));
        const jsonChapters = ymExtractChaptersFromEmbeddedJson(fetched.html, fetched.url);
        probe = {
          requestedUrl: testUrl,
          finalUrl: fetched.url,
          htmlLength: fetched.html.length,
          h1: mangaHubNormalizeText($('h1').first().text()),
          pageTitle: mangaHubNormalizeText($('title').first().text()),
          rawAnchorChaptersCount: rawAnchorChapters.length,
          rawAnchorChaptersSample: rawAnchorChapters.slice(0, 10),
          paginationLinksSample: paginationLinks.slice(0, 10),
          jsonChaptersCount: jsonChapters.length,
          parsedTitle: parsed?.title || null,
          parsedTotalChapters: parsed?.totalChapters || 0,
          parsedChaptersCount: parsed?.chapters?.length || 0,
          parsedChaptersFirst5: (parsed?.chapters || []).slice(0, 5),
          parsedChaptersLast5: (parsed?.chapters || []).slice(-5),
        };
      } catch (probeErr) {
        probe = { requestedUrl: testUrl, error: probeErr.message || String(probeErr) };
      }
    }

    let chapterProbe = null;
    if (testChapterUrl) {
      try {
        const fetched = await mangaHubFetchHtml(testChapterUrl, testChapterUrl);
        const $ = cheerio.load(fetched.html);
        const rawBodyImgs = [];
        $('body img').each((_, el) => {
          const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-original') || '';
          if (src) rawBodyImgs.push({ src: src.slice(0, 180), cls: String($(el).attr('class') || '').slice(0, 60), alt: String($(el).attr('alt') || '').slice(0, 40) });
        });
        const nextLinks = [];
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href') || '';
          const text = mangaHubNormalizeText($(el).text());
          if (/chapter|read|след|впер|next/i.test(`${href} ${text}`)) {
            nextLinks.push({ text: text.slice(0, 50), href: href.slice(0, 140), rel: $(el).attr('rel') || '' });
          }
        });
        const extractedPages = await mangaHubExtractChapterPageImages(testChapterUrl, '', { html: fetched.html, finalUrl: fetched.url });
        chapterProbe = {
          requestedUrl: testChapterUrl,
          finalUrl: fetched.url,
          htmlLength: fetched.html.length,
          h1: mangaHubNormalizeText($('h1').first().text()),
          pageTitle: mangaHubNormalizeText($('title').first().text()),
          rawBodyImgsCount: rawBodyImgs.length,
          rawBodyImgsSample: rawBodyImgs.slice(0, 12),
          extractedPagesCount: extractedPages.length,
          extractedPagesSample: extractedPages.slice(0, 8),
          nextLinksSample: nextLinks.slice(0, 10),
        };
      } catch (chProbeErr) {
        chapterProbe = { requestedUrl: testChapterUrl, error: chProbeErr.message || String(chProbeErr) };
      }
    }

    return res.json({
      success: true,
      telegramConfigured: Boolean(TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID),
      botsCount: TG_ACTIVE_BOTS.length,
      activeBots: TG_ACTIVE_BOTS.map((b) => b.botIndex),
      linkDownloadBots: getLinkDownloadBots().map((b) => b.botIndex),
      linkBotAssignments: Array.from(mangaHubJobBotMap.entries()).map(([jobId, botIndex]) => ({ jobId, botIndex })),
      batchChapters: MANGA_HUB_BATCH_CHAPTERS,
      browserProxyConfigured: Boolean(BROWSER_PROXY_URL),
      browserProxyActive,
      browserProxyQueued: browserProxyQueue.length,
      workerActive: mangaHubDownloadWorkerActive,
      activeJobIds: Array.from(mangaHubActiveJobIds),
      autoSyncRunning: mangaHubAutoSyncRunning,
      lastAutoSyncAt: mangaHubLastAutoSyncAt,
      jobs: jobsRes.rows,
      tracked: trackedRes.rows,
      probe,
      chapterProbe,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

app.get('/api/manga-hub/status', (_req, res) => res.json({
  success: true,
  running: mangaHubScanRunning || mangaHubDownloadWorkerActive,
  downloadWorkerActive: mangaHubDownloadWorkerActive,
  currentJobId: mangaHubCurrentJobId,
  lastScanAt: mangaHubLastScanAt,
  lastAutoSyncAt: mangaHubLastAutoSyncAt,
  lastSummary: mangaHubLastScanSummary,
}));

app.get('/api/manga-hub/overview', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    const q = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER(WHERE status IN ('queued','downloading'))::int AS waiting,
        COUNT(*) FILTER(WHERE status = 'done')::int AS done,
        COUNT(*) FILTER(WHERE status = 'error')::int AS errors,
        MAX(updated_at) AS last_scan_at
      FROM public.manga_hub_download_jobs
    `);
    res.json({ success: true, totals: q.rows[0], counts: q.rows[0], lastScanAt: q.rows[0]?.last_scan_at || mangaHubLastAutoSyncAt });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/manga-hub/queue', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const q = await pool.query('SELECT * FROM public.manga_hub_download_jobs ORDER BY priority DESC, created_at ASC LIMIT $1', [Math.min(200, Math.max(1, Number(req.query.limit) || 100))]);
    res.json({ success: true, items: q.rows, queue: q.rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/manga-hub/scan-now', async (_req, res) => {
  try {
    const report = await mangaHubAutoSyncTrackedMangas();
    return res.json({ success: true, ...report });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message || 'Ошибка сканирования' });
  }
});

app.post('/api/manga-hub/search', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const query = mangaHubNormalizeText(req.body?.query || '');
    const q = await pool.query(
      query
        ? `SELECT * FROM public.manga_hub_catalog WHERE lower(title) LIKE $1 ORDER BY updated_at DESC LIMIT 60`
        : `SELECT * FROM public.manga_hub_catalog ORDER BY updated_at DESC LIMIT 60`,
      query ? [`%${query.toLowerCase()}%`] : []
    );
    return res.json({ success: true, results: q.rows, items: q.rows });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message || 'Ошибка поиска' });
  }
});

app.patch('/api/manga-hub/queue/priority', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const id = String(req.body?.id || req.body?.fingerprint || '').trim();
    const priority = Math.max(-100, Math.min(100, Number(req.body?.priority || 0)));
    if (id) {
      await pool.query('UPDATE public.manga_hub_download_jobs SET priority = $2, updated_at = NOW() WHERE id = $1', [id, priority]).catch(() => {});
    }
    return res.json({ success: true, priority });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message || 'Ошибка приоритета' });
  }
});

app.post('/api/manga-hub/import-selected', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const fps = Array.isArray(req.body?.fingerprints) ? req.body.fingerprints.map(String).slice(0, 50) : [];
    if (!fps.length) return res.status(400).json({ success: false, error: 'Не выбраны тайтлы' });
    const q = await pool.query('SELECT * FROM public.manga_hub_queue WHERE fingerprint = ANY($1::text[])', [fps]);
    const queued = [];
    for (const row of q.rows) {
      const enq = await mangaHubEnqueueDownloadJob({
        sourceUrl: row.source_url,
        sourceName: row.source_name,
        title: row.title,
        cover: row.cover,
        mangaStatus: row.manga_status,
        totalChapters: row.total_chapters,
        autoSync: true,
      });
      queued.push(enq.job);
    }
    return res.json({ success: true, processed: queued.length, imported: queued, errors: [] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// --- Фоновые воркеры Render: очередь закачки + автообновление новых глав ---
const MANGA_HUB_AUTO_SYNC_MS = Math.max(10 * 60_000, (Number(process.env.MANGA_HUB_AUTO_SYNC_MINUTES) || 180) * 60_000);

setTimeout(() => {
  // Запуск очереди закачки при старте и каждые 10 секунд
  mangaHubProcessNextDownloadJob().catch(err => console.error('[MangaHub queue boot]', err));
  const dlTimer = setInterval(() => {
    mangaHubProcessNextDownloadJob().catch(() => {});
  }, 10_000);
  if (typeof dlTimer.unref === 'function') dlTimer.unref();

  // Автопроверка новых глав для всех скачанных манг
  if (String(process.env.MANGA_HUB_AUTO_SCAN || 'true').trim().toLowerCase() !== 'false') {
    setTimeout(() => {
      mangaHubAutoSyncTrackedMangas().catch(err => console.error('[MangaHub initial auto-sync]', err));
      mangaHubAutoImportFromSources().catch(err => console.error('[MangaHub initial sources auto-import]', err));
      const syncTimer = setInterval(() => {
        mangaHubAutoSyncTrackedMangas().catch(err => console.error('[MangaHub scheduled auto-sync]', err));
        mangaHubAutoImportFromSources().catch(err => console.error('[MangaHub scheduled sources auto-import]', err));
      }, MANGA_HUB_AUTO_SYNC_MS);
      if (typeof syncTimer.unref === 'function') syncTimer.unref();
    }, 25_000);
  }
}, 5_000);


// ============================================================================
// ИМПОРТ ИЗ ВК, TELEGRAM (КАНАЛЫ / TELEGRAPH / TELEGRAM MINI APPS) + ПОЧИНКА ГЛАВ
// ============================================================================
function mangaHubIsVkHost(hostname) {
  return /^(?:[a-z0-9-]+\.)*vk\.(?:com|ru)$/i.test(String(hostname || '').trim());
}

function mangaHubSafeExternalUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    const h = u.hostname.toLowerCase();
    // Защита от SSRF (блокируем локальные и приватные адреса)
    if (
      h === 'localhost' ||
      h === '0.0.0.0' ||
      h === '::1' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
    ) {
      return null;
    }
    u.hash = '';
    return u.toString();
  } catch (_) {
    return null;
  }
}

async function mangaHubFetchExternal(rawUrl, extraHeaders = {}) {
  const safeUrl = mangaHubSafeExternalUrl(rawUrl);
  if (!safeUrl) throw new Error('Некорректный или запрещённый URL');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 24000);
  let directErr = null;
  try {
    const res = await fetch(safeUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/json,*/*;q=0.8',
        'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.7',
        ...extraHeaders,
      },
    });
    if (!res.ok) {
      directErr = new Error(`HTTP ${res.status} при запросе ${safeUrl}`);
    } else {
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      const buf = Buffer.from(await res.arrayBuffer());
      let text = '';
      const headLatin = buf.subarray(0, 2048).toString('latin1').toLowerCase();
      const isCp1251 = /windows-1251|cp1251/i.test(contentType) || /charset=["']?\s*(?:windows-1251|cp1251)/i.test(headLatin);
      if (isCp1251) {
        try {
          text = new TextDecoder('windows-1251').decode(buf);
        } catch (_) {
          text = buf.toString('utf8');
        }
      } else {
        text = buf.toString('utf8');
      }
      if (!isCloudflareOrAntiBotHtml(text)) {
        return { text, contentType, url: res.url || safeUrl };
      }
      directErr = new Error('Обнаружена защита Cloudflare/антибот');
    }
  } catch (err) {
    directErr = err;
  } finally {
    clearTimeout(timer);
  }

  if (BROWSER_PROXY_URL) {
    try {
      console.warn(`[BrowserProxy Fallback][External P=10] ${safeUrl} (${directErr?.message || 'blocked'})`);
      const proxied = await fetchHtmlViaBrowserProxy(safeUrl, { scroll: false, priority: 10 });
      if (proxied && proxied.html) {
        return { text: proxied.html, contentType: 'text/html', url: proxied.url || safeUrl };
      }
    } catch (pxErr) {
      console.warn(`[BrowserProxy Fallback][External] ошибка:`, pxErr.message || pxErr);
    }
  }
  throw directErr || new Error(`Не удалось загрузить ${safeUrl}`);
}

function vkUnwrapAwayUrl(rawHref) {
  const s = String(rawHref || '').trim().replace(/&amp;/g, '&');
  if (!s) return '';
  try {
    const u = new URL(s, 'https://vk.com');
    if (u.pathname.includes('/away.php') && u.searchParams.get('to')) {
      return decodeURIComponent(u.searchParams.get('to'));
    }
    return u.href;
  } catch (_) {
    return s;
  }
}

async function vkExtractAlbumPhotosGuest(albumUrl) {
  const mobileAlb = String(albumUrl || '').replace(/^https?:\/\/(?:(?:www|m)\.)?vk\.(?:com|ru)/i, 'https://m.vk.com');
  const urls = [];
  const seen = new Set();
  const addPhoto = (u) => {
    const clean = String(u || '').trim().replace(/&amp;/g, '&');
    if (!clean || !/^https?:\/\//i.test(clean)) return;
    if (!/(?:userapi\.com|vkuserphoto)/i.test(clean)) return;
    if (/(?:avatar|emoji|sticker|icon|camera_)/i.test(clean)) return;
    if (!seen.has(clean)) { seen.add(clean); urls.push(clean); }
  };

  for (const tryUrl of [mobileAlb, `https://r.jina.ai/${mobileAlb}`]) {
    try {
      const { text } = await mangaHubFetchExternal(tryUrl, {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        Referer: 'https://m.vk.com/',
      });
      if (!text) continue;
      for (const img of vkExtractArticleImages(text)) addPhoto(img);
      const rawRe = /https?:\/\/sun\d+-\d+\.userapi\.com\/[^\s"'<>\)]+\.(?:jpe?g|png|webp)(?:\?[^\s"'<>\)]*)?/gi;
      let m;
      while ((m = rawRe.exec(text)) !== null) addPhoto(m[0]);
      if (urls.length >= 2) break;
    } catch (_) {}
  }
  return urls;
}

async function mangaHubExtractTelegraphChapter(url) {
  const { text: html, url: finalUrl } = await mangaHubFetchExternal(url);
  const $ = cheerio.load(html);
  const title = mangaHubNormalizeText($('article h1, h1').first().text() || $('meta[property="og:title"]').attr('content') || 'Глава');
  const author = mangaHubNormalizeText($('address a[rel="author"], address').first().text()) || 'Telegram';
  const pages = [];
  $('article img, .tl_article_content img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src');
    const abs = ymToAbsUrl(finalUrl, src);
    if (abs && !pages.includes(abs)) pages.push(abs);
  });
  return { title, author, pages, finalUrl };
}

async function mangaHubExtractVkArticleDirect(url) {
  const { text: html, url: finalUrl } = await mangaHubFetchExternal(url, { Referer: 'https://vk.com/' });
  const $ = cheerio.load(html);
  const title = mangaHubNormalizeText($('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text() || 'Глава');
  const pages = vkExtractArticleImages(html);
  return { title, pages, finalUrl };
}

async function mangaHubExtractTelegramChannelEntries(channelUrl) {
  const u = new URL(channelUrl);
  const pathParts = u.pathname.split('/').filter(Boolean);
  // t.me/s/channel или t.me/channel или t.me/channel/123
  let channel = pathParts[0] === 's' ? pathParts[1] : pathParts[0];
  let singlePostId = pathParts[0] === 's' ? pathParts[2] : pathParts[1];
  if (!channel) throw new Error('Не удалось определить имя Telegram-канала');

  // Проверяем, не ссылка ли это на Telegram Mini App (t.me/bot_name/app_name?startapp=...)
  if (singlePostId && !/^\d+$/.test(singlePostId)) {
    // Попробуем загрузить страницу t.me, вдруг там есть открытая ссылка на WebApp
    const { text: tgHtml } = await mangaHubFetchExternal(channelUrl);
    const webAppLinkM = tgHtml.match(/https?:\/\/(?!(?:t\.me|telegram\.org|cdn-telegram\.org|core\.telegram\.org))[a-zA-Z0-9.-]+\.[a-z]{2,}(?:\/[^"'\s<>]*)?/i);
    if (webAppLinkM && !/\.(?:js|css|ico|svg|png|jpg|webp)$/i.test(webAppLinkM[0])) {
      return { redirectMiniAppUrl: webAppLinkM[0], channelName: channel, entries: [] };
    }
    throw new Error(
      'Это ссылка запуска Telegram Mini App (t.me/бот/приложение). Telegram скрывает внутренний адрес мини-приложения от серверов. Откройте мини-приложение в Telegram Web/Desktop, скопируйте его прямой https:// URL (или ссылку на страницу манги/API внутри мини-приложения) и вставьте сюда.'
    );
  }

  const targetWebUrl = singlePostId
    ? `https://t.me/${channel}/${singlePostId}?embed=1&mode=tme`
    : `https://t.me/s/${channel}`;

  const { text: html, url: finalUrl } = await mangaHubFetchExternal(targetWebUrl);
  const $ = cheerio.load(html);
  const channelTitle = mangaHubNormalizeText($('.tgme_channel_info_header_title, .tgme_widget_message_owner_name').first().text()) || `@${channel}`;
  const entries = [];

  const msgBlocks = $('.tgme_widget_message_wrap, .tgme_widget_message').length
    ? $('.tgme_widget_message_wrap, .tgme_widget_message')
    : $('body');

  const seenPostIds = new Set();
  msgBlocks.each((_, el) => {
    const $m = $(el);
    const dataPost = $m.attr('data-post') || $m.find('[data-post]').first().attr('data-post') || '';
    if (dataPost && seenPostIds.has(dataPost)) return;
    if (dataPost) seenPostIds.add(dataPost);

    const msgText = mangaHubNormalizeText($m.find('.tgme_widget_message_text').text());
    const telegraphUrls = [];
    const externalAppUrls = [];

    $m.find('.tgme_widget_message_text a[href], .tgme_widget_message_inline_button[href], a.tgme_widget_message_link_preview[href]').each((__, aEl) => {
      const href = String($(aEl).attr('href') || '').trim();
      if (!/^https?:\/\//i.test(href)) return;
      if (/telegra\.ph\//i.test(href)) {
        if (!telegraphUrls.includes(href)) telegraphUrls.push(href);
      } else if (!/(?:t\.me|telegram\.me|telegram\.org)/i.test(href)) {
        if (!externalAppUrls.includes(href)) externalAppUrls.push(href);
      }
    });

    const photoUrls = [];
    $m.find('.tgme_widget_message_photo_wrap, a[style*="background-image"]').each((__, pEl) => {
      const style = String($(pEl).attr('style') || '');
      const bm = style.match(/background-image\s*:\s*url\(['"]?([^'")]+)['"]?\)/i);
      if (bm && bm[1] && !photoUrls.includes(bm[1])) {
        photoUrls.push(bm[1]);
      }
    });

    const chapNum = ymParseExplicitChapterNumber(msgText) ?? ymParseChapterNumber(msgText);
    if (telegraphUrls.length > 0 || photoUrls.length >= 2 || externalAppUrls.length > 0) {
      entries.push({
        postId: dataPost || String(entries.length + 1),
        text: msgText,
        chapterNumber: chapNum,
        telegraphUrls,
        externalAppUrls,
        photoUrls,
      });
    }
  });

  return { channelName: channelTitle, entries, finalUrl };
}

async function mangaHubExtractMiniAppOrGeneric(rawUrl, initData = '') {
  const extraHeaders = {};
  if (initData) {
    extraHeaders['X-Telegram-Init-Data'] = initData;
    extraHeaders['Authorization'] = initData.startsWith('tma ') || initData.startsWith('Bearer ') ? initData : `tma ${initData}`;
  }
  const { text, contentType, url: finalUrl } = await mangaHubFetchExternal(rawUrl, extraHeaders);

  // Вариант 1: Mini App API вернул JSON (массив страниц, объект главы или карточку манги с главами)
  if (contentType.includes('application/json') || text.trim().startsWith('{') || text.trim().startsWith('[')) {
    try {
      const json = JSON.parse(text);
      const pagesSet = new Set();
      ymCollectUrlsFromAnyValue(json, finalUrl, pagesSet);
      const pages = ymSortChapterPageUrls(Array.from(pagesSet).filter(u => !ymIsNonPageAssetUrl(u)));
      const title = mangaHubNormalizeText(json?.title || json?.name || json?.manga?.title || json?.data?.title || '');
      const cover = mangaHubSafeAssetUrl(json?.cover || json?.cover_url || json?.poster || json?.data?.cover || '', finalUrl);
      const status = mangaHubParseStatus(json?.status || json?.data?.status || '');
      const rawChapters = Array.isArray(json?.chapters) ? json.chapters : (Array.isArray(json?.data?.chapters) ? json.data.chapters : []);
      return { kind: 'json', title, cover, status, pages, rawChapters, finalUrl };
    } catch (_) {}
  }

  // Вариант 2: HTML страница Telegram Mini App / внешней читалки
  const $ = cheerio.load(text);
  const title = mangaHubNormalizeText(
    $('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').first().text() || ''
  );
  const cover = ymExtractBestCoverFromDom($, text, finalUrl, title);
  const bodyText = mangaHubNormalizeText($('body').text()).slice(0, 4000);
  const status = mangaHubParseStatus(bodyText);
  const { genres, tags } = ymExtractGenresAndTagsFromDom($);

  // Пробуем собрать страницы прямо с этой страницы (если ссылка ведёт на главу Mini App)
  const pageSet = new Set();
  $('body img').each((_, el) => {
    const attribs = el && el.attribs ? el.attribs : {};
    for (const [k, v] of Object.entries(attribs)) {
      if (v && (k === 'src' || k === 'srcset' || k.startsWith('data-'))) {
        ymCollectUrlsFromAnyValue(v, finalUrl, pageSet);
      }
    }
  });
  ymCollectUrlsFromAnyValue(text.replace(/<head[\s\S]*?<\/head>/gi, ''), finalUrl, pageSet);
  const pages = ymSortChapterPageUrls(
    ymFilterDominantPagePrefix(Array.from(pageSet).filter(u => !ymIsNonPageAssetUrl(u) && (!cover || ymStripQuery(u) !== ymStripQuery(cover))))
  );

  // Пробуем также собрать ссылки на главы (если ссылка ведёт на карточку тайтла в Mini App)
  const chapters = [];
  const seenChUrls = new Set();
  $('a[href]').each((_, el) => {
    const href = ymToAbsUrl(finalUrl, $(el).attr('href'));
    const label = mangaHubNormalizeText($(el).text());
    if (!href || seenChUrls.has(href) || !mangaHubLooksLikeChapter(label, href)) return;
    seenChUrls.add(href);
    const num = ymParseExplicitChapterNumber(label) ?? ymParseChapterNumber(href);
    chapters.push({
      chapterNumber: num,
      title: mangaHubCleanChapterTitle(label, num),
      chapterUrl: href,
    });
  });

  let finalPagesList = pages;
  let finalTitleText = title;
  if (finalPagesList.length <= 2 && chapters.length === 0 && BROWSER_PROXY_URL) {
    try {
      console.warn(`[BrowserProxy Fallback][MiniApp P=10] ${finalUrl} (обычно найдено ${finalPagesList.length} стр.)`);
      const proxied = await extractChapterPagesViaBrowserProxy(finalUrl, { priority: 10 });
      if (proxied && Array.isArray(proxied.pages) && proxied.pages.length > finalPagesList.length) {
        finalPagesList = proxied.pages;
        if (!finalTitleText && proxied.title) finalTitleText = proxied.title;
      }
    } catch (pxErr) {
      console.warn(`[BrowserProxy Fallback][MiniApp] ошибка:`, pxErr.message || pxErr);
    }
  }
  return { kind: 'html', title: finalTitleText, cover, status, genres, tags, pages: finalPagesList, chapters, finalUrl };
}

async function mangaHubRunSocialImport({
  url = '',
  mangaId = '',
  mangaTitle = '',
  mangaStatus = 'Онгоинг',
  chapterNumber = null,
  vkToken = '',
  tgInitData = '',
  autoSync = true,
  maxChapters = 20,
} = {}) {
  await ensureMangaHubTables();
  await ensureVkMangaAndChaptersSchema();

  const safeUrl = mangaHubSafeExternalUrl(url);
  if (!safeUrl) throw new Error('Укажите корректную https:// ссылку на ВК, Telegram, Telegraph или Telegram Mini App');
  const parsedUrl = new URL(safeUrl);
  const host = parsedUrl.hostname.toLowerCase();
  const limitCh = Math.max(1, Math.min(80, Number(maxChapters) || 20));

  const report = {
    sourceUrl: safeUrl,
    platform: 'miniapp',
    manga: null,
    addedChapters: [],
    skippedChapters: 0,
    errors: [],
  };

  // Хелпер: создать или найти целевой профиль манги
  const ensureTargetManga = async (detectedTitle, detectedCover = '', detectedAuthor = '', detectedStatus = '', detectedGenres = [], detectedTags = [], sourceLabel = 'Telegram') => {
    if (mangaId) {
      const existingQ = await pool.query('SELECT * FROM public.mangas WHERE id::text = $1 LIMIT 1', [String(mangaId)]);
      if (existingQ.rows[0]) return existingQ.rows[0];
    }
    const finalTitle = mangaHubNormalizeText(mangaTitle || detectedTitle) || 'Новая манга';
    const finalStatus = mangaHubParseStatus(mangaStatus || detectedStatus || 'Онгоинг');
    const created = await mangaHubResolveOrCreateManga({
      title: finalTitle,
      author: detectedAuthor || sourceLabel,
      cover: detectedCover || '',
      description: '',
      status: finalStatus,
      mediaType: 'Манхва',
      releaseYear: '',
      genres: detectedGenres,
      tags: detectedTags.length ? detectedTags : [sourceLabel],
      source: sourceLabel,
      sourceUrl: safeUrl,
    }, 0);
    return created;
  };

  // Хелпер: сохранить список картинок как главу в Telegram и БД
  const saveImagesAsChapter = async (targetManga, chSeq, chTitle, rawImageUrls, refererUrl, sourceLabel) => {
    const cleanImgs = (Array.isArray(rawImageUrls) ? rawImageUrls : []).filter(Boolean);
    if (!cleanImgs.length) throw new Error('Не найдено изображений страниц');
    const storedPages = await mirrorPagesInParallel(
      cleanImgs,
      (i) => `${targetManga.id}_s${chSeq}_p${i + 1}`,
      refererUrl,
      { preferLinkBots: true, pauseMs: 160 }
    );
    if (!storedPages.length) throw new Error('Не удалось загрузить страницы в Telegram');
    const cleanTitle = mangaHubCleanChapterTitle(chTitle, chSeq);
    await mangaHubSaveChapterToDbAndSupabase(targetManga.id, targetManga.title, chSeq, cleanTitle, storedPages, sourceLabel);
    report.addedChapters.push({ chapterNumber: chSeq, title: cleanTitle, pagesCount: storedPages.length });
  };

  // 1) VK.COM
  if (mangaHubIsVkHost(host)) {
    report.platform = 'vk';
    // 1a) Прямая статья ВК: https://vk.com/@group-slug
    if (/^\/@/.test(parsedUrl.pathname)) {
      const art = await mangaHubExtractVkArticleDirect(safeUrl);
      const meta = vkParseChapterMeta(art.title, '');
      const targetManga = await ensureTargetManga(meta.mangaTitle, art.pages[0] || '', 'VK', mangaStatus, [], ['VK'], 'VK');
      report.manga = targetManga;
      const idx = await ymLoadExistingChapterIndexes(targetManga.id);
      const seq = (chapterNumber != null && Number.isFinite(Number(chapterNumber)))
        ? Math.floor(Number(chapterNumber))
        : (meta.chapterNumber != null ? Math.floor(meta.chapterNumber) : (idx.maxSeq + 1));
      await saveImagesAsChapter(targetManga, seq, `Глава ${seq}`, art.pages, safeUrl, 'VK');
      return report;
    }

    // 1b) Фотоальбом ВК: https://vk.com/album-12345_67890
    const albumM = parsedUrl.pathname.match(/\/album(-?\d+)_(\d+)/i);
    if (albumM) {
      const token = String(vkToken || VK_DEFAULT_SERVICE_TOKEN || '').trim();
      if (!token) throw new Error('Для импорта альбома ВК нужен сервисный ключ VK API (укажите токен в поле или VK_SERVICE_TOKEN на сервере)');
      const params = new URLSearchParams({
        v: VK_API_VERSION,
        access_token: token,
        owner_id: albumM[1],
        album_id: albumM[2],
        count: '200',
      });
      const r = await fetch(`https://api.vk.com/method/photos.get?${params.toString()}`);
      const j = await r.json().catch(() => null);
      if (!j || j.error) throw new Error(`VK photos.get: ${j?.error?.error_msg || 'Ошибка API'}`);
      const items = Array.isArray(j.response?.items) ? j.response.items : [];
      const photoUrls = items.map(vkPickBestPhotoUrl).filter(Boolean);
      const targetManga = await ensureTargetManga(mangaTitle || `VK Альбом ${albumM[2]}`, photoUrls[0] || '', 'VK', mangaStatus, [], ['VK'], 'VK');
      report.manga = targetManga;
      const idx = await ymLoadExistingChapterIndexes(targetManga.id);
      const seq = (chapterNumber != null && Number.isFinite(Number(chapterNumber))) ? Math.floor(Number(chapterNumber)) : (idx.maxSeq + 1);
      await saveImagesAsChapter(targetManga, seq, `Глава ${seq}`, photoUrls, 'https://vk.com/', 'VK');
      return report;
    }

    // 1c) Сообщество / стена ВК (vk.com/club123, vk.com/public123, vk.com/domain)
    const clubM = parsedUrl.pathname.match(/^\/(?:club|public)(\d+)/i);
    const domainSeg = parsedUrl.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
    const vkReport = await runVkArticlesImport({
      ownerId: clubM ? `-${clubM[1]}` : '',
      domain: clubM ? '' : domainSeg,
      serviceToken: vkToken || VK_DEFAULT_SERVICE_TOKEN,
      count: 40,
      maxChapters: limitCh,
      communityName: mangaTitle || domainSeg || 'VK',
    });
    report.addedChapters = vkReport.addedChapters || [];
    report.skippedChapters = vkReport.skippedExisting || 0;
    report.errors = vkReport.errors || [];
    report.manga = (vkReport.createdMangas && vkReport.createdMangas[0]) || null;
    if (report.manga?.id && autoSync && !mangaHubIsCompletedStatus(mangaStatus)) {
      await pool.query(
        `INSERT INTO public.manga_hub_tracked (manga_id, title, source_name, source_url, cover, manga_status, auto_sync, last_synced_at, updated_at)
         VALUES ($1,$2,'VK',$3,$4,$5,TRUE,NOW(),NOW())
         ON CONFLICT (manga_id) DO UPDATE SET source_url = EXCLUDED.source_url, auto_sync = TRUE, last_synced_at = NOW()`,
        [report.manga.id, report.manga.title, safeUrl, report.manga.cover || '', mangaHubParseStatus(mangaStatus)]
      ).catch(() => {});
    }
    return report;
  }

  // 2) TELEGRAPH (telegra.ph)
  if (host.includes('telegra.ph')) {
    report.platform = 'telegraph';
    const tgArt = await mangaHubExtractTelegraphChapter(safeUrl);
    const num = (chapterNumber != null && Number.isFinite(Number(chapterNumber)))
      ? Math.floor(Number(chapterNumber))
      : (ymParseExplicitChapterNumber(tgArt.title) ?? ymParseChapterNumber(tgArt.title));
    const guessTitle = mangaTitle || tgArt.title.replace(/(?:[-–—|•:]\s*)?(?:глав[аые]?|гл\.?)\s*[#№:.-]?\s*\d+.*$/i, '').trim() || tgArt.title;
    const targetManga = await ensureTargetManga(guessTitle, tgArt.pages[0] || '', tgArt.author, mangaStatus, [], ['Telegram'], 'Telegram');
    report.manga = targetManga;
    const idx = await ymLoadExistingChapterIndexes(targetManga.id);
    const seq = num != null && Number.isFinite(num) ? Math.floor(num) : (idx.maxSeq + 1);
    await saveImagesAsChapter(targetManga, seq, `Глава ${seq}`, tgArt.pages, safeUrl, 'Telegram');
    return report;
  }

  // 3) TELEGRAM КАНАЛ / ПОСТ (t.me / telegram.me)
  if (host === 't.me' || host === 'telegram.me' || host.endsWith('.t.me')) {
    report.platform = 'telegram';
    const chData = await mangaHubExtractTelegramChannelEntries(safeUrl);
    if (chData.redirectMiniAppUrl) {
      return mangaHubRunSocialImport({
        url: chData.redirectMiniAppUrl,
        mangaId, mangaTitle, mangaStatus, chapterNumber, vkToken, tgInitData, autoSync, maxChapters: limitCh,
      });
    }
    if (!chData.entries.length) {
      throw new Error('В канале/посте не найдено глав (картинок или ссылок на Telegraph/Mini App). Убедитесь, что канал публичный.');
    }

    const firstCover = chData.entries[0]?.photoUrls?.[0] || '';
    const targetManga = await ensureTargetManga(mangaTitle || chData.channelName, firstCover, chData.channelName, mangaStatus, [], ['Telegram'], 'Telegram');
    report.manga = targetManga;
    const idx = await ymLoadExistingChapterIndexes(targetManga.id);

    let imported = 0;
    for (const entry of chData.entries) {
      if (imported >= limitCh) break;
      try {
        let pagesToSave = [];
        let refUrl = safeUrl;
        let detectedTitle = entry.text || '';

        if (entry.telegraphUrls.length > 0) {
          const tgArt = await mangaHubExtractTelegraphChapter(entry.telegraphUrls[0]);
          pagesToSave = tgArt.pages;
          refUrl = entry.telegraphUrls[0];
          if (!detectedTitle) detectedTitle = tgArt.title;
        } else if (entry.externalAppUrls.length > 0) {
          const appRes = await mangaHubExtractMiniAppOrGeneric(entry.externalAppUrls[0], tgInitData);
          pagesToSave = appRes.pages || [];
          refUrl = entry.externalAppUrls[0];
          if (!detectedTitle) detectedTitle = appRes.title;
        } else if (entry.photoUrls.length >= 2) {
          pagesToSave = entry.photoUrls;
        }

        if (!pagesToSave.length) continue;
        const seq = (entry.chapterNumber != null && Number.isFinite(Number(entry.chapterNumber)))
          ? Math.floor(Number(entry.chapterNumber))
          : (idx.maxSeq + 1);
        const existingChap = idx.existingChapterPagesMap.get(`num:${seq}`);
        if (existingChap && existingChap.pagesCount > 2) {
          report.skippedChapters++;
          continue;
        }

        await saveImagesAsChapter(targetManga, seq, `Глава ${seq}`, pagesToSave, refUrl, 'Telegram');
        idx.existingNumbers.add(seq);
        if (seq > idx.maxSeq) idx.maxSeq = seq;
        imported++;
      } catch (e) {
        report.errors.push(`Пост ${entry.postId}: ${e.message || e}`);
      }
    }

    if (autoSync && !mangaHubIsCompletedStatus(mangaStatus)) {
      await pool.query(
        `INSERT INTO public.manga_hub_tracked (manga_id, title, source_name, source_url, cover, manga_status, known_chapters, auto_sync, last_synced_at, updated_at)
         VALUES ($1,$2,'Telegram',$3,$4,$5,$6,TRUE,NOW(),NOW())
         ON CONFLICT (manga_id) DO UPDATE SET source_url = EXCLUDED.source_url, known_chapters = GREATEST(public.manga_hub_tracked.known_chapters, EXCLUDED.known_chapters), auto_sync = TRUE, last_synced_at = NOW()`,
        [targetManga.id, targetManga.title, safeUrl, targetManga.cover || '', mangaHubParseStatus(mangaStatus), idx.maxSeq]
      ).catch(() => {});
    }
    return report;
  }

  // 4) TELEGRAM MINI APP / ВНЕШНЯЯ ВЕБ-ЧИТАЛКА (любой публичный https:// URL)
  report.platform = 'miniapp';
  const appData = await mangaHubExtractMiniAppOrGeneric(safeUrl, tgInitData);
  const targetManga = await ensureTargetManga(
    appData.title || mangaTitle || parsedUrl.hostname,
    appData.cover || appData.pages?.[0] || '',
    parsedUrl.hostname,
    mangaStatus || appData.status,
    appData.genres || [],
    appData.tags || ['Mini App'],
    'TG Mini App'
  );
  report.manga = targetManga;
  const idx = await ymLoadExistingChapterIndexes(targetManga.id);

  // Если на странице сразу есть картинки одной главы
  if (appData.pages && appData.pages.length >= 2) {
    const seq = (chapterNumber != null && Number.isFinite(Number(chapterNumber)))
      ? Math.floor(Number(chapterNumber))
      : (ymParseExplicitChapterNumber(appData.title) ?? (idx.maxSeq + 1));
    await saveImagesAsChapter(targetManga, seq, `Глава ${seq}`, appData.pages, safeUrl, 'TG Mini App');
    return report;
  }

  // Если на странице список глав Mini App
  if (appData.chapters && appData.chapters.length > 0) {
    let imported = 0;
    const sortedCh = [...appData.chapters].sort((a, b) => (a.chapterNumber ?? 99999) - (b.chapterNumber ?? 99999));
    for (const ch of sortedCh) {
      if (imported >= limitCh) break;
      const seq = (ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber)))
        ? Math.floor(Number(ch.chapterNumber))
        : (idx.maxSeq + 1);
      const existingChap = idx.existingChapterPagesMap.get(`num:${seq}`);
      if (existingChap && existingChap.pagesCount > 2) {
        report.skippedChapters++;
        continue;
      }
      try {
        const chPageData = await mangaHubExtractMiniAppOrGeneric(ch.chapterUrl, tgInitData);
        if (!chPageData.pages || !chPageData.pages.length) {
          report.errors.push(`Глава ${seq}: страницы не найдены`);
          continue;
        }
        await saveImagesAsChapter(targetManga, seq, `Глава ${seq}`, chPageData.pages, ch.chapterUrl, 'TG Mini App');
        idx.existingNumbers.add(seq);
        if (seq > idx.maxSeq) idx.maxSeq = seq;
        imported++;
      } catch (e) {
        report.errors.push(`Глава ${seq}: ${e.message || e}`);
      }
    }
    return report;
  }

  throw new Error('На странице Mini App не удалось автоматически найти главы или картинки. Попробуйте вставить прямую ссылку на главу или JSON API мини-приложения (при закрытом доступе укажите X-Telegram-Init-Data).');
}


// ============================================================================
// СКАНИРОВАНИЕ КАТАЛОГА МАНГИ ИЗ ВК-ГРУПП, TELEGRAM-КАНАЛОВ, БОТОВ И MINI APPS
// ============================================================================
function socialExtractGenericCatalogCards(html, pageUrl, sourceLabel = 'TG Mini App') {
  const $ = cheerio.load(html);
  const byUrl = new Map();

  $('a[href]').each((_, el) => {
    const rawHref = String($(el).attr('href') || '').trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) return;
    const abs = ymToAbsUrl(pageUrl, rawHref);
    if (!abs || !mangaHubSafeExternalUrl(abs)) return;
    try {
      const u = new URL(abs);
      if (/\.(?:jpg|jpeg|png|webp|gif|svg|css|js|xml|json|pdf|zip)$/i.test(u.pathname)) return;
      if (/^\/?(?:login|register|auth|profile|settings|about|terms|privacy|help|faq|search|catalog|home|index)?\/?$/i.test(u.pathname)) return;
    } catch (_) { return; }

    const $a = $(el);
    const $card = $a.closest('article, [class*="card"], [class*="item"], [class*="manga"], [class*="title"], [class*="comic"], [class*="book"], [class*="tile"], li');
    const $scope = $card.length ? $card : $a;
    const $img = $scope.find('img').first();
    const coverRaw = $img.attr('data-src') || $img.attr('data-original') || $img.attr('data-lazy-src') || $img.attr('src') || '';
    const cover = coverRaw ? ymToAbsUrl(pageUrl, coverRaw) : '';

    let title = mangaHubNormalizeText(
      $a.attr('title')
      || $scope.find('h1, h2, h3, h4, [class*="title"], [class*="name"]').first().text()
      || $img.attr('alt')
      || $a.text()
    );
    title = title.replace(/\s*(?:глав[аы]?|ch\.?)\s*\d+.*$/i, '').trim();
    if (!title || title.length < 2 || title.length > 160) return;
    if (/^(главная|каталог|жанры|войти|регистрация|читать|далее|назад|поиск|все|меню|профиль)$/i.test(title)) return;
    // Требуем либо обложку, либо явный манга-путь в URL
    const looksLikeMangaPath = /\/(?:manga|title|comics|manhwa|manhua|book|series|work|read|chapter)\//i.test(abs);
    if (!cover && !looksLikeMangaPath) return;

    const cardText = mangaHubNormalizeText($scope.text());
    const chapMatch = cardText.match(/(\d{1,5})\s*(?:глав(?:а|ы)?|гл\.?|ch(?:apters?)?)/i)
      || cardText.match(/(?:глав(?:а|ы)?|гл\.?)\s*[:№#-]?\s*(\d{1,5})/i);
    const totalChapters = chapMatch ? Number(chapMatch[1]) : 0;
    const status = /заверш[её]н|completed|заморож|продолжается|онгоинг|ongoing|анонс/i.test(cardText)
      ? mangaHubParseStatus(cardText)
      : 'Онгоинг';

    const prev = byUrl.get(abs);
    if (!prev || (!prev.cover && cover) || (prev.totalChapters === 0 && totalChapters > 0)) {
      byUrl.set(abs, {
        id: 'soc_' + crypto.createHash('sha1').update(abs).digest('hex').slice(0, 12),
        platform: 'miniapp',
        sourceName: sourceLabel,
        sourceUrl: abs,
        title,
        cover: cover || prev?.cover || '',
        author: sourceLabel,
        mangaStatus: status,
        totalChapters: Math.max(totalChapters, prev?.totalChapters || 0),
        chapters: [],
      });
    }
  });

  return Array.from(byUrl.values()).slice(0, 80);
}

async function mangaHubScanSocialCatalog({ url = '', vkToken = '', tgInitData = '' } = {}) {
  const safeUrl = mangaHubSafeExternalUrl(url);
  if (!safeUrl) throw new Error('Укажите корректную https:// ссылку на группу ВК, Telegram-канал, бота или Telegram Mini App');
  const parsedUrl = new URL(safeUrl);
  const host = parsedUrl.hostname.toLowerCase();

  // Хелпер для обогащения статуса «уже на сайте»
  const enrichWithLocalStatus = async (items) => {
    let localByNorm = new Map();
    try {
      const { rows } = await pool.query('SELECT id, title, chapters_count FROM public.mangas');
      for (const m of rows) {
        const k = ymNormalizeMangaTitleKey(m.title);
        if (k) localByNorm.set(k, m);
      }
    } catch (_) {}
    return items.map((it) => {
      const local = localByNorm.get(ymNormalizeMangaTitleKey(it.title)) || null;
      return {
        ...it,
        localMangaId: local ? String(local.id) : null,
        localChaptersCount: local ? Number(local.chapters_count || 0) : 0,
      };
    });
  };

  // ==================== 1. ВКОНТАКТЕ ====================
  if (mangaHubIsVkHost(host)) {
    // 1a) Прямая статья ВК
    if (/^\/@/.test(parsedUrl.pathname)) {
      const art = await mangaHubExtractVkArticleDirect(safeUrl);
      const meta = vkParseChapterMeta(art.title, '');
      const items = await enrichWithLocalStatus([{
        id: 'vk_art_' + crypto.createHash('sha1').update(safeUrl).digest('hex').slice(0, 10),
        platform: 'vk',
        sourceName: 'VK Статья',
        sourceUrl: safeUrl,
        title: meta.mangaTitle || art.title,
        cover: art.pages[0] || '',
        author: 'VK',
        mangaStatus: 'Онгоинг',
        totalChapters: 1,
        chapters: [{
          chapterNumber: meta.chapterNumber ?? 1,
          title: mangaHubCleanChapterTitle(meta.fullTitle, meta.chapterNumber ?? 1),
          url: safeUrl,
          type: 'vk_article',
        }],
      }]);
      return { platform: 'vk', sourceTitle: 'Статья ВКонтакте', items };
    }

    // 1b) Фотоальбом ВК (работает и с токеном, и без токена через гостевой парсер)
    const albumM = parsedUrl.pathname.match(/\/album(-?\d+)_(\d+)/i);
    if (albumM) {
      const token = String(vkToken || VK_DEFAULT_SERVICE_TOKEN || '').trim();
      let photoUrls = [];
      if (token) {
        const params = new URLSearchParams({ v: VK_API_VERSION, access_token: token, owner_id: albumM[1], album_id: albumM[2], count: '200' });
        const r = await fetch(`https://api.vk.com/method/photos.get?${params.toString()}`);
        const j = await r.json().catch(() => null);
        if (j && !j.error) {
          photoUrls = (j.response?.items || []).map(vkPickBestPhotoUrl).filter(Boolean);
        }
      }
      if (!photoUrls.length) {
        photoUrls = await vkExtractAlbumPhotosGuest(safeUrl);
      }
      if (!photoUrls.length) {
        throw new Error('Не удалось получить фото из альбома ВК без авторизации (возможно, альбом закрыт настройками приватности).');
      }
      const items = await enrichWithLocalStatus([{
        id: `vk_alb_${albumM[1]}_${albumM[2]}`,
        platform: 'vk',
        sourceName: 'VK Альбом',
        sourceUrl: safeUrl,
        title: `Альбом ВК #${albumM[2]}`,
        cover: photoUrls[0] || '',
        author: 'VK',
        mangaStatus: 'Онгоинг',
        totalChapters: 1,
        chapters: [{ chapterNumber: 1, title: 'Глава 1', url: safeUrl, type: 'photos', photoUrls }],
      }]);
      return { platform: 'vk', sourceTitle: 'Альбом ВКонтакте', items };
    }

    // 1c) Группа / паблик ВК (через VK API, либо публичный HTML-фоллбек без токена!)
    const clubM = parsedUrl.pathname.match(/^\/(?:club|public)(\d+)/i);
    const domainSeg = parsedUrl.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
    const token = String(vkToken || VK_DEFAULT_SERVICE_TOKEN || '').trim();
    const grouped = new Map();

    const pushVkChapter = (mangaTitle, cover, chNum, chTitle, chUrl, chType = 'vk_article', photoUrls = [], statusHint = 'Онгоинг') => {
      const cleanManga = mangaHubNormalizeText(mangaTitle) || domainSeg || 'VK Манга';
      const key = vkNormalizeTitleKey(cleanManga) || cleanManga.toLowerCase();
      if (!grouped.has(key)) {
        grouped.set(key, {
          id: 'vk_' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 10),
          platform: 'vk',
          sourceName: `VK @${domainSeg || 'group'}`,
          sourceUrl: safeUrl,
          title: cleanManga,
          cover: cover || '',
          author: domainSeg || 'VK',
          mangaStatus: statusHint || 'Онгоинг',
          chapters: [],
          _seenUrls: new Set(),
        });
      }
      const bucket = grouped.get(key);
      if (!bucket.cover && cover) bucket.cover = cover;
      const dedup = chUrl || (chNum != null ? `n:${chNum}` : chTitle);
      if (!bucket._seenUrls.has(dedup)) {
        bucket._seenUrls.add(dedup);
        bucket.chapters.push({
          chapterNumber: chNum,
          title: mangaHubCleanChapterTitle(chTitle, chNum),
          url: chUrl || '',
          type: chType,
          photoUrls: Array.isArray(photoUrls) ? photoUrls : [],
        });
      }
    };

    if (token) {
      let resolvedOwnerId = clubM ? `-${clubM[1]}` : '';
      const params = new URLSearchParams({ v: VK_API_VERSION, access_token: token, count: '100' });
      if (resolvedOwnerId) params.set('owner_id', resolvedOwnerId);
      else if (domainSeg) params.set('domain', domainSeg);

      const wallRes = await fetch(`https://api.vk.com/method/wall.get?${params.toString()}`);
      const wallJson = await wallRes.json().catch(() => null);
      if (!wallJson || wallJson.error) {
        throw new Error(`VK wall.get: ${wallJson?.error?.error_msg || 'Ошибка доступа к стене группы'}`);
      }
      const posts = Array.isArray(wallJson?.response?.items) ? wallJson.response.items : [];
      if (!resolvedOwnerId && posts[0]?.owner_id) {
        resolvedOwnerId = String(posts[0].owner_id);
      }

      for (const post of posts) {
        const atts = Array.isArray(post?.attachments) ? post.attachments : [];
        const artAtt = atts.find((a) => a && a.type === 'article' && a.article);
        const linkAtt = atts.find((a) => a && a.type === 'link' && a.link && a.link.url);
        const photos = atts.filter((a) => a && a.type === 'photo' && a.photo).map((a) => vkPickBestPhotoUrl(a.photo)).filter(Boolean);
        const postStatus = /заверш[её]н|финал|конец/i.test(post.text || '') ? 'Завершён' : 'Онгоинг';

        if (artAtt) {
          const art = artAtt.article;
          const artUrl = String(art.url || art.view_url || '').trim();
          const meta = vkParseChapterMeta(art.title || '', post.text || '');
          const cover = art.photo ? vkPickBestPhotoUrl(art.photo) : (photos[0] || '');
          pushVkChapter(meta.mangaTitle, cover, meta.chapterNumber, meta.fullTitle, artUrl, 'vk_article', [], postStatus);
        } else if (linkAtt && /telegra\.ph|vk\.(?:com|ru)\/@|yamiko\.me|mangahub\.ru|mangashi\.org/i.test(linkAtt.link.url)) {
          const meta = vkParseChapterMeta(linkAtt.link.title || '', post.text || '');
          const cover = linkAtt.link.photo ? vkPickBestPhotoUrl(linkAtt.link.photo) : (photos[0] || '');
          const linkType = /telegra\.ph/i.test(linkAtt.link.url) ? 'telegraph' : (/vk\.(?:com|ru)\/@/i.test(linkAtt.link.url) ? 'vk_article' : 'external');
          pushVkChapter(meta.mangaTitle, cover, meta.chapterNumber, meta.fullTitle, linkAtt.link.url, linkType, [], postStatus);
        } else if (photos.length >= 2) {
          const meta = vkParseChapterMeta('', post.text || '');
          pushVkChapter(meta.mangaTitle, photos[0], meta.chapterNumber, meta.fullTitle, '', 'photos', photos, postStatus);
        }
      }

      // Дополнительно проверяем фотоальбомы группы (многие переводчики выкладывают главы в альбомы ВК)
      if (resolvedOwnerId) {
        try {
          const albParams = new URLSearchParams({
            v: VK_API_VERSION,
            access_token: token,
            owner_id: resolvedOwnerId,
            need_covers: '1',
            count: '60',
          });
          const albRes = await fetch(`https://api.vk.com/method/photos.getAlbums?${albParams.toString()}`);
          const albJson = await albRes.json().catch(() => null);
          const albums = Array.isArray(albJson?.response?.items) ? albJson.response.items : [];
          for (const alb of albums) {
            if (!alb || !alb.id || !alb.title || Number(alb.size || 0) < 2) continue;
            const meta = vkParseChapterMeta(alb.title, alb.description || '');
            const albUrl = `https://vk.com/album${resolvedOwnerId}_${alb.id}`;
            const cover = alb.thumb_src || '';
            pushVkChapter(meta.mangaTitle, cover, meta.chapterNumber, meta.fullTitle, albUrl, 'vk_album', [], 'Онгоинг');
          }
        } catch (_) {}
      }
    } else {
      // ==================== ОБХОД БЕЗ VK TOKEN (МНОГОУРОВНЕВЫЙ ГОСТЕВОЙ ПАРСЕР) ====================
      const mobileUrl = safeUrl.replace(/^https?:\/\/(?:(?:www|m)\.)?vk\.(?:com|ru)/i, 'https://m.vk.com');
      const desktopUrl = safeUrl.replace(/^https?:\/\/(?:(?:www|m)\.)?vk\.(?:com|ru)/i, 'https://vk.com');
      const linkedTgChannels = [];
      const detectedAlbumUrls = new Set();

      const parseVkGuestHtml = (rawHtml) => {
        if (!rawHtml || rawHtml.length < 200) return;
        const $ = cheerio.load(rawHtml);

        // 1) Ищем связанный Telegram-канал переводчиков в шапке/описании/постах (на случай если стена закрыта)
        $('a[href]').each((_, el) => {
          const unwrapped = vkUnwrapAwayUrl($(el).attr('href'));
          if (/^https?:\/\/(?:t\.me|telegram\.me)\/[a-zA-Z0-9_]{4,}/i.test(unwrapped) && !/\/(?:addstickers|joinchat|share)/i.test(unwrapped)) {
            const cleanTg = unwrapped.split('?')[0].replace(/\/+$/, '');
            if (!linkedTgChannels.includes(cleanTg)) linkedTgChannels.push(cleanTg);
          }
          if (/\/album-\d+_\d+/i.test(unwrapped)) {
            const cleanAlb = unwrapped.split('?')[0];
            detectedAlbumUrls.add(cleanAlb);
          }
        });

        // 2) Парсим каждый пост на стене (статьи ВК, ссылки через /away.php, альбомы, серии картинок)
        const postNodes = $('.wall_item, .post, [data-post-id], article');
        const scanScope = postNodes.length ? postNodes : $('body');

        scanScope.each((_, postEl) => {
          const $post = $(postEl);
          const postText = mangaHubNormalizeText($post.find('.pi_text, .wall_post_text, .wi_body, p').text() || $post.text()).slice(0, 600);
          const postStatus = /заверш[её]н|финал|конец/i.test(postText) ? 'Завершён' : 'Онгоинг';

          const postImgs = [];
          $post.find('img, a[style*="background-image"], div[style*="background-image"]').each((__, imgEl) => {
            const $im = $(imgEl);
            const rawSrc = $im.attr('data-src_big') || $im.attr('data-src') || $im.attr('src') || '';
            const style = String($im.attr('style') || '');
            const bgM = style.match(/background-image\s*:\s*url\(['"]?([^'")]+)['"]?\)/i);
            const cand = (rawSrc || (bgM ? bgM[1] : '')).split('|')[0].trim();
            if (cand && /(?:userapi\.com|vkuserphoto)/i.test(cand) && !/(?:avatar|emoji|sticker|icon|camera_|_50\.|_100\.)/i.test(cand)) {
              if (!postImgs.includes(cand)) postImgs.push(cand);
            }
          });

          let foundLinkInPost = false;
          $post.find('a[href]').each((__, aEl) => {
            const rawHref = String($(aEl).attr('href') || '').trim();
            if (!rawHref) return;
            const unwrapped = vkUnwrapAwayUrl(rawHref);
            const label = mangaHubNormalizeText($(aEl).attr('title') || $(aEl).text());

            if (/vk\.(?:com|ru)\/@/i.test(unwrapped) || /^\/@/.test(rawHref)) {
              const artUrl = unwrapped.startsWith('http') ? unwrapped : ymToAbsUrl('https://vk.com', rawHref);
              const meta = vkParseChapterMeta(label, postText);
              pushVkChapter(meta.mangaTitle, postImgs[0] || '', meta.chapterNumber, meta.fullTitle, artUrl, 'vk_article', [], postStatus);
              foundLinkInPost = true;
            } else if (/telegra\.ph\//i.test(unwrapped)) {
              const meta = vkParseChapterMeta(label, postText);
              pushVkChapter(meta.mangaTitle, postImgs[0] || '', meta.chapterNumber, meta.fullTitle, unwrapped, 'telegraph', [], postStatus);
              foundLinkInPost = true;
            } else if (/yamiko\.me|mangahub\.ru|mangashi\.org/i.test(unwrapped)) {
              const meta = vkParseChapterMeta(label, postText);
              pushVkChapter(meta.mangaTitle, postImgs[0] || '', meta.chapterNumber, meta.fullTitle, unwrapped, 'external', [], postStatus);
              foundLinkInPost = true;
            } else if (/vk\.(?:com|ru)\/album-\d+_\d+/i.test(unwrapped)) {
              const meta = vkParseChapterMeta(label, postText);
              pushVkChapter(meta.mangaTitle, postImgs[0] || '', meta.chapterNumber, meta.fullTitle, unwrapped.split('?')[0], 'vk_album', [], postStatus);
              foundLinkInPost = true;
            }
          });

          if (!foundLinkInPost && postImgs.length >= 2) {
            const meta = vkParseChapterMeta('', postText);
            pushVkChapter(meta.mangaTitle, postImgs[0], meta.chapterNumber, meta.fullTitle, '', 'photos', postImgs, postStatus);
          }
        });
      };

      const parseVkMarkdownMirror = (mdText) => {
        if (!mdText || mdText.length < 150) return;
        // Извлекаем ссылки вида [Название](https://...) и голые URL из зеркала r.jina.ai
        const mdLinkRe = /\[([^\]]{2,140})\]\((https?:\/\/[^)\s]+)\)/gi;
        let mm;
        while ((mm = mdLinkRe.exec(mdText)) !== null) {
          const label = mangaHubNormalizeText(mm[1]);
          const unwrapped = vkUnwrapAwayUrl(mm[2]);
          if (/^https?:\/\/(?:t\.me|telegram\.me)\/[a-zA-Z0-9_]{4,}/i.test(unwrapped) && !/\/(?:addstickers|joinchat|share)/i.test(unwrapped)) {
            const cleanTg = unwrapped.split('?')[0].replace(/\/+$/, '');
            if (!linkedTgChannels.includes(cleanTg)) linkedTgChannels.push(cleanTg);
          }
          if (/vk\.(?:com|ru)\/@/i.test(unwrapped)) {
            const meta = vkParseChapterMeta(label, '');
            pushVkChapter(meta.mangaTitle, '', meta.chapterNumber, meta.fullTitle, unwrapped, 'vk_article', []);
          } else if (/telegra\.ph\//i.test(unwrapped)) {
            const meta = vkParseChapterMeta(label, '');
            pushVkChapter(meta.mangaTitle, '', meta.chapterNumber, meta.fullTitle, unwrapped, 'telegraph', []);
          } else if (/vk\.(?:com|ru)\/album-\d+_\d+/i.test(unwrapped)) {
            const meta = vkParseChapterMeta(label, '');
            pushVkChapter(meta.mangaTitle, '', meta.chapterNumber, meta.fullTitle, unwrapped.split('?')[0], 'vk_album', []);
          }
        }
        const bareRe = /https?:\/\/(?:(?:m\.)?vk\.(?:com|ru)\/@[^\s)"'<>]+|telegra\.ph\/[^\s)"'<>]+|t\.me\/[a-zA-Z0-9_]{4,})/gi;
        let bm;
        while ((bm = bareRe.exec(mdText)) !== null) {
          const u = bm[0];
          if (/^https?:\/\/t\.me\//i.test(u)) {
            const cleanTg = u.split('?')[0].replace(/\/+$/, '');
            if (!linkedTgChannels.includes(cleanTg)) linkedTgChannels.push(cleanTg);
          } else if (/telegra\.ph/i.test(u)) {
            const slug = decodeURIComponent(u.split('/').pop() || 'Глава').replace(/-/g, ' ');
            const meta = vkParseChapterMeta(slug, '');
            pushVkChapter(meta.mangaTitle, '', meta.chapterNumber, meta.fullTitle, u, 'telegraph', []);
          } else if (/vk\.(?:com|ru)\/@/i.test(u)) {
            const slug = decodeURIComponent(u.split('/').pop() || 'Статья').replace(/-/g, ' ');
            const meta = vkParseChapterMeta(slug, '');
            pushVkChapter(meta.mangaTitle, '', meta.chapterNumber, meta.fullTitle, u, 'vk_article', []);
          }
        }
      };

      // Шаг 1: Прямой запрос мобильной и десктопной версий ВК
      const guestAttempts = [
        {
          url: mobileUrl,
          headers: {
            'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
            Referer: 'https://m.vk.com/',
          },
        },
        {
          url: desktopUrl,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            Referer: 'https://vk.com/',
          },
        },
      ];

      for (const att of guestAttempts) {
        try {
          const fetched = await mangaHubFetchExternal(att.url, att.headers);
          if (fetched && fetched.text) parseVkGuestHtml(fetched.text);
        } catch (_) {}
        if (grouped.size > 0) break;
      }

      // Шаг 2: Если ВК показал заглушку входа серверу Render — пробуем публичный ридер-прокси r.jina.ai (без токена)
      if (grouped.size === 0) {
        for (const mirrorUrl of [`https://r.jina.ai/${mobileUrl}`, `https://r.jina.ai/${desktopUrl}`]) {
          try {
            const fetched = await mangaHubFetchExternal(mirrorUrl, { Accept: 'text/plain,text/markdown,*/*' });
            if (fetched && fetched.text) parseVkMarkdownMirror(fetched.text);
          } catch (_) {}
          if (grouped.size > 0) break;
        }
      }

      // Шаг 3: Если на стене ВК ничего нет, но в шапке/описании группы найден их Telegram-канал — автоматически открываем его каталог!
      if (grouped.size === 0 && linkedTgChannels.length > 0) {
        try {
          const tgCatalog = await mangaHubScanSocialCatalog({ url: linkedTgChannels[0], vkToken: '', tgInitData });
          if (tgCatalog && Array.isArray(tgCatalog.items) && tgCatalog.items.length > 0) {
            return {
              ...tgCatalog,
              sourceTitle: `ВК @${domainSeg} → найден их Telegram (${tgCatalog.sourceTitle})`,
            };
          }
        } catch (_) {}
      }
    }

    const items = await enrichWithLocalStatus(
      Array.from(grouped.values()).map(({ _seenUrls, ...rest }) => {
        rest.chapters.sort((a, b) => (a.chapterNumber ?? 99999) - (b.chapterNumber ?? 99999));
        return { ...rest, totalChapters: rest.chapters.length };
      })
    );

    if (!items.length && !token) {
      throw new Error('ВК полностью скрыл стену этой группы от гостей без входа. Обойти без аккаунта ВК можно 2 способами: 1) вставьте ссылку на их Telegram-канал (t.me/...), 2) или откройте «Вставить ссылки/HTML вручную» ниже и скопируйте ссылки на нужные статьи/главы.');
    }
    return { platform: 'vk', sourceTitle: `ВК: ${domainSeg || 'Сообщество'}`, items };
  }

  // ==================== 2. TELEGRAPH ====================
  if (host.includes('telegra.ph')) {
    const art = await mangaHubExtractTelegraphChapter(safeUrl);
    const num = ymParseExplicitChapterNumber(art.title) ?? ymParseChapterNumber(art.title) ?? 1;
    const guessTitle = art.title.replace(/(?:[-–—|•:]\s*)?(?:глав[аые]?|гл\.?)\s*[#№:.-]?\s*\d+.*$/i, '').trim() || art.title;
    const items = await enrichWithLocalStatus([{
      id: 'tgh_' + crypto.createHash('sha1').update(safeUrl).digest('hex').slice(0, 10),
      platform: 'telegraph',
      sourceName: 'Telegraph',
      sourceUrl: safeUrl,
      title: guessTitle,
      cover: art.pages[0] || '',
      author: art.author || 'Telegram',
      mangaStatus: 'Онгоинг',
      totalChapters: 1,
      chapters: [{ chapterNumber: num, title: mangaHubCleanChapterTitle(art.title, num), url: safeUrl, type: 'telegraph' }],
    }]);
    return { platform: 'telegraph', sourceTitle: 'Статья Telegraph', items };
  }

  // ==================== 3. TELEGRAM КАНАЛЫ И БОТЫ ====================
  if (host === 't.me' || host === 'telegram.me' || host.endsWith('.t.me')) {
    const pathParts = parsedUrl.pathname.split('/').filter(Boolean);
    const channel = pathParts[0] === 's' ? pathParts[1] : pathParts[0];
    const secondPart = pathParts[0] === 's' ? pathParts[2] : pathParts[1];

    // Проверка на Telegram Bot / Mini App ссылку (t.me/my_bot или t.me/my_bot/app)
    if ((secondPart && !/^\d+$/.test(secondPart)) || (channel && /bot$/i.test(channel))) {
      const { text: botHtml } = await mangaHubFetchExternal(safeUrl);
      const $b = cheerio.load(botHtml);
      const botDesc = mangaHubNormalizeText($b('.tgme_page_description').text());
      const linkedUrls = [];
      $b('a[href]').each((_, el) => {
        const h = String($(el).attr('href') || '').trim();
        if (/^https?:\/\//i.test(h) && !/(?:t\.me|telegram\.org|telegram\.me|cdn-telegram\.org)/i.test(h) && !/\.(?:png|jpg|webp|svg|ico|css|js)$/i.test(h)) {
          if (!linkedUrls.includes(h)) linkedUrls.push(h);
        }
      });
      if (linkedUrls.length > 0) {
        return mangaHubScanSocialCatalog({ url: linkedUrls[0], vkToken, tgInitData });
      }
      throw new Error(
        `Ссылка ведёт на Telegram-бота / Mini App (@${channel}). Telegram скрывает внутренний https:// адрес мини-приложения от внешних серверов. Откройте это мини-приложение в Telegram Web/Desktop, скопируйте его прямой https:// URL (или JSON API каталога) и вставьте сюда — откроется полноценный каталог тайтлов.`
      );
    }

    // Публичный Telegram-канал: собираем посты с последних 2 страниц (до ~50 постов)
    const chData1 = await mangaHubExtractTelegramChannelEntries(safeUrl);
    if (chData1.redirectMiniAppUrl) {
      return mangaHubScanSocialCatalog({ url: chData1.redirectMiniAppUrl, vkToken, tgInitData });
    }
    const allEntries = [...(chData1.entries || [])];

    // Подгружаем ещё 1 страницу назад для более полного каталога канала
    if (!secondPart && allEntries.length > 0) {
      const postNums = allEntries
        .map(e => Number(String(e.postId || '').split('/').pop()))
        .filter(n => Number.isFinite(n) && n > 1);
      if (postNums.length > 0) {
        const minPostId = Math.min(...postNums);
        try {
          const olderRes = await mangaHubExtractTelegramChannelEntries(`https://t.me/s/${channel}?before=${minPostId}`);
          if (olderRes && Array.isArray(olderRes.entries)) {
            allEntries.push(...olderRes.entries);
          }
        } catch (_) {}
      }
    }

    const grouped = new Map();
    for (const entry of allEntries) {
      const tagM = String(entry.text || '').match(/#([^\s#@]+)/);
      let guessManga = tagM ? tagM[1].replace(/_/g, ' ').trim() : '';
      if (!guessManga) {
        const firstLine = String(entry.text || '').split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#') && !/^https?:\/\//i.test(l)) || '';
        guessManga = firstLine
          .replace(/(?:[-–—|•:]\s*)?(?:глав[аые]?|гл\.?|ch(?:apter)?)\s*[#№:.-]?\s*\d+.*$/i, '')
          .trim()
          .slice(0, 90);
      }
      if (!guessManga) guessManga = chData1.channelName || `@${channel}`;

      const key = vkNormalizeTitleKey(guessManga) || guessManga.toLowerCase();
      if (!grouped.has(key)) {
        grouped.set(key, {
          id: 'tg_' + crypto.createHash('sha1').update(`${channel}_${key}`).digest('hex').slice(0, 10),
          platform: 'telegram',
          sourceName: `TG ${chData1.channelName || '@' + channel}`,
          sourceUrl: safeUrl,
          title: guessManga,
          cover: entry.photoUrls?.[0] || '',
          author: chData1.channelName || `@${channel}`,
          mangaStatus: /заверш[её]н|финал/i.test(entry.text || '') ? 'Завершён' : 'Онгоинг',
          chapters: [],
          _seen: new Set(),
        });
      }
      const bucket = grouped.get(key);
      if (!bucket.cover && entry.photoUrls?.[0]) bucket.cover = entry.photoUrls[0];

      const chNum = entry.chapterNumber;
      const chUrl = entry.telegraphUrls[0] || entry.externalAppUrls[0] || '';
      const chType = entry.telegraphUrls[0] ? 'telegraph' : (entry.externalAppUrls[0] ? 'miniapp' : 'photos');
      const dedupKey = chUrl || `post:${entry.postId}`;
      if (!bucket._seen.has(dedupKey)) {
        bucket._seen.add(dedupKey);
        bucket.chapters.push({
          chapterNumber: chNum,
          title: mangaHubCleanChapterTitle(chNum != null ? `Глава ${chNum}` : entry.text.slice(0, 60), chNum),
          url: chUrl,
          type: chType,
          photoUrls: entry.photoUrls || [],
        });
      }
    }

    const items = await enrichWithLocalStatus(
      Array.from(grouped.values()).map(({ _seen, ...rest }) => {
        rest.chapters.sort((a, b) => (a.chapterNumber ?? 99999) - (b.chapterNumber ?? 99999));
        return { ...rest, totalChapters: rest.chapters.length };
      })
    );
    return { platform: 'telegram', sourceTitle: `Telegram: ${chData1.channelName || '@' + channel}`, items };
  }

  // ==================== 4. TELEGRAM MINI APP / ВНЕШНЯЯ ЧИТАЛКА / JSON API ====================
  const extraHeaders = {};
  if (tgInitData) {
    extraHeaders['X-Telegram-Init-Data'] = tgInitData;
    extraHeaders['Authorization'] = tgInitData.startsWith('tma ') || tgInitData.startsWith('Bearer ') ? tgInitData : `tma ${tgInitData}`;
  }
  const { text, contentType, url: finalUrl } = await mangaHubFetchExternal(safeUrl, extraHeaders);

  // 4a) JSON API каталог Mini App
  if (contentType.includes('application/json') || text.trim().startsWith('{') || text.trim().startsWith('[')) {
    try {
      const json = JSON.parse(text);
      const arr = Array.isArray(json)
        ? json
        : (json?.items || json?.mangas || json?.titles || json?.catalog || json?.results || json?.data?.items || json?.data || []);
      if (Array.isArray(arr) && arr.length > 0 && typeof arr[0] === 'object') {
        const mapped = arr.slice(0, 80).map((obj, idx) => {
          const itemTitle = mangaHubNormalizeText(obj.title || obj.name || obj.rus_name || obj.russian || `Тайтл #${idx + 1}`);
          const itemCover = ymToAbsUrl(finalUrl, obj.cover || obj.cover_url || obj.coverUrl || obj.poster || obj.image || obj.thumbnail || '');
          const itemUrl = ymToAbsUrl(finalUrl, obj.url || obj.href || obj.link || '') || finalUrl;
          const totalCh = Number(obj.chapters_count || obj.chaptersCount || obj.total_chapters || (Array.isArray(obj.chapters) ? obj.chapters.length : 0)) || 0;
          return {
            id: 'tma_' + crypto.createHash('sha1').update(`${itemUrl}_${itemTitle}_${idx}`).digest('hex').slice(0, 10),
            platform: 'miniapp',
            sourceName: parsedUrl.hostname,
            sourceUrl: itemUrl,
            title: itemTitle,
            cover: itemCover,
            author: obj.author || parsedUrl.hostname,
            mangaStatus: mangaHubParseStatus(obj.status || 'Онгоинг'),
            totalChapters: totalCh,
            chapters: Array.isArray(obj.chapters) ? obj.chapters.map((c, ci) => ({
              chapterNumber: Number(c.chapter_number ?? c.number ?? (ci + 1)),
              title: mangaHubCleanChapterTitle(c.title || c.name || `Глава ${ci + 1}`, Number(c.chapter_number ?? c.number ?? (ci + 1))),
              url: ymToAbsUrl(finalUrl, c.url || c.href || ''),
              type: 'miniapp',
            })) : [],
          };
        });
        const items = await enrichWithLocalStatus(mapped);
        return { platform: 'miniapp', sourceTitle: `Mini App API: ${parsedUrl.hostname}`, items };
      }
    } catch (_) {}
  }

  // 4b) HTML каталог Mini App
  const genericCards = socialExtractGenericCatalogCards(text, finalUrl, parsedUrl.hostname);
  if (genericCards.length >= 2) {
    const items = await enrichWithLocalStatus(genericCards);
    return { platform: 'miniapp', sourceTitle: `Mini App: ${parsedUrl.hostname}`, items };
  }

  // 4c) Одиночная страница манги / главы в Mini App
  const singleApp = await mangaHubExtractMiniAppOrGeneric(finalUrl, tgInitData);
  const items = await enrichWithLocalStatus([{
    id: 'tma_single_' + crypto.createHash('sha1').update(finalUrl).digest('hex').slice(0, 10),
    platform: 'miniapp',
    sourceName: parsedUrl.hostname,
    sourceUrl: finalUrl,
    title: singleApp.title || parsedUrl.hostname,
    cover: singleApp.cover || singleApp.pages?.[0] || '',
    author: parsedUrl.hostname,
    mangaStatus: singleApp.status || 'Онгоинг',
    totalChapters: singleApp.chapters?.length || (singleApp.pages?.length ? 1 : 0),
    chapters: (singleApp.chapters || []).map((c, ci) => ({
      chapterNumber: c.chapterNumber ?? (ci + 1),
      title: c.title,
      url: c.chapterUrl,
      type: 'miniapp',
    })),
  }]);
  return { platform: 'miniapp', sourceTitle: `Mini App: ${parsedUrl.hostname}`, items };
}

// Маршрут сканирования каталога из ВК / Telegram / Ботов / Mini Apps
app.post('/api/manga-hub/social-catalog', async (req, res) => {
  try {
    await ensureMangaHubTables();
    const body = req.body || {};
    const rawText = String(body.rawText || body.pastedHtml || '').trim();
    if (rawText) {
      // Разбираем вставленный вручную список ссылок или HTML со страницы ВК / Telegram без авторизации
      const grouped = new Map();
      const foundUrls = [];
      const addFound = (label, rawU) => {
        const u = vkUnwrapAwayUrl(rawU);
        if (!u || !/^https?:\/\//i.test(u)) return;
        if (!/(?:vk\.(?:com|ru)\/(?:@|album-)|telegra\.ph\/|yamiko\.me|mangahub\.ru|mangashi\.org)/i.test(u)) return;
        if (foundUrls.some(x => x.url === u)) return;
        foundUrls.push({ label: mangaHubNormalizeText(label), url: u });
      };
      if (rawText.includes('<a')) {
        const $ = cheerio.load(rawText);
        $('a[href]').each((_, el) => addFound($(el).attr('title') || $(el).text(), $(el).attr('href')));
      }
      const urlRe = /https?:\/\/[^\s"'<>()]+/gi;
      let m;
      while ((m = urlRe.exec(rawText)) !== null) {
        addFound('', m[0]);
      }
      for (const entry of foundUrls) {
        const slug = decodeURIComponent(entry.url.split('/').pop() || 'Глава').replace(/[-_]+/g, ' ');
        const meta = vkParseChapterMeta(entry.label || slug, '');
        const key = vkNormalizeTitleKey(meta.mangaTitle) || meta.mangaTitle.toLowerCase();
        if (!grouped.has(key)) {
          grouped.set(key, {
            id: 'man_' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 10),
            platform: 'vk',
            sourceName: 'Из ссылок',
            sourceUrl: entry.url,
            title: meta.mangaTitle,
            cover: '',
            author: 'VK / TG',
            mangaStatus: 'Онгоинг',
            chapters: [],
          });
        }
        const b = grouped.get(key);
        const type = /telegra\.ph/i.test(entry.url) ? 'telegraph' : (/album-/i.test(entry.url) ? 'vk_album' : (/vk\.(?:com|ru)\/@/i.test(entry.url) ? 'vk_article' : 'miniapp'));
        b.chapters.push({
          chapterNumber: meta.chapterNumber,
          title: mangaHubCleanChapterTitle(meta.fullTitle, meta.chapterNumber),
          url: entry.url,
          type,
        });
      }
      const items = Array.from(grouped.values()).map(it => {
        it.chapters.sort((a, b) => (a.chapterNumber ?? 99999) - (b.chapterNumber ?? 99999));
        return { ...it, totalChapters: it.chapters.length, localMangaId: null, localChaptersCount: 0 };
      });
      if (!items.length) {
        throw new Error('В вставленном тексте не найдено ссылок на статьи ВК (vk.com/@...), альбомы ВК, Telegraph или сайты манги.');
      }
      return res.json({ success: true, platform: 'manual', sourceTitle: 'Собранный каталог из ссылок', items });
    }

    const catalog = await mangaHubScanSocialCatalog({
      url: body.url || body.sourceUrl || '',
      vkToken: body.vkToken || body.serviceToken || '',
      tgInitData: body.tgInitData || body.initData || '',
    });
    return res.json({ success: true, ...catalog });
  } catch (err) {
    console.error('POST /api/manga-hub/social-catalog:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка сканирования каталога' });
  }
});

// Импорт конкретной выбранной манги из каталога ВК / Telegram / Mini App
async function mangaHubImportSelectedSocialItem(item, options = {}) {
  await ensureMangaHubTables();
  await ensureVkMangaAndChaptersSchema();
  if (!item || !item.title) throw new Error('Не передана карточка манги для скачивания');

  const tgInitData = String(options.tgInitData || '').trim();
  const vkToken = String(options.vkToken || '').trim();
  const mangaStatus = mangaHubParseStatus(options.mangaStatus || item.mangaStatus || 'Онгоинг');
  const sourceLabel = item.sourceName || (item.platform === 'vk' ? 'VK' : item.platform === 'telegram' ? 'Telegram' : 'TG Mini App');
  const limitCh = Math.max(1, Math.min(80, Number(options.maxChapters) || 30));

  // Если у карточки нет предсобранного списка глав, но есть прямая ссылка — используем стандартный social-import
  if (!Array.isArray(item.chapters) || item.chapters.length === 0) {
    return mangaHubRunSocialImport({
      url: item.sourceUrl,
      mangaId: options.mangaId || '',
      mangaTitle: options.mangaTitle || item.title,
      mangaStatus,
      vkToken,
      tgInitData,
      autoSync: options.autoSync !== false && !mangaHubIsCompletedStatus(mangaStatus),
      maxChapters: limitCh,
    });
  }

  let targetManga = null;
  if (options.mangaId) {
    const q = await pool.query('SELECT * FROM public.mangas WHERE id::text = $1 LIMIT 1', [String(options.mangaId)]);
    targetManga = q.rows[0] || null;
  }
  if (!targetManga) {
    targetManga = await mangaHubResolveOrCreateManga({
      title: options.mangaTitle || item.title,
      author: item.author || sourceLabel,
      cover: item.cover || '',
      description: '',
      status: mangaStatus,
      mediaType: 'Манхва',
      releaseYear: '',
      genres: [],
      tags: [sourceLabel],
      source: sourceLabel,
      sourceUrl: item.sourceUrl || '',
    }, 0);
  }

  const idx = await ymLoadExistingChapterIndexes(targetManga.id);
  const report = {
    sourceUrl: item.sourceUrl,
    platform: item.platform || 'social',
    manga: targetManga,
    addedChapters: [],
    skippedChapters: 0,
    errors: [],
  };

  let imported = 0;
  const sortedChapters = [...item.chapters].sort((a, b) => (a.chapterNumber ?? 99999) - (b.chapterNumber ?? 99999));

  for (const ch of sortedChapters) {
    if (imported >= limitCh) break;
    const seq = (ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber)))
      ? Math.floor(Number(ch.chapterNumber))
      : (idx.maxSeq + 1);
    const existingChap = idx.existingChapterPagesMap.get(`num:${seq}`);
    if (existingChap && existingChap.pagesCount > 2) {
      report.skippedChapters++;
      continue;
    }

    try {
      let rawImgs = [];
      let refUrl = ch.url || item.sourceUrl || 'https://vk.com/';

      if (ch.type === 'photos' && Array.isArray(ch.photoUrls) && ch.photoUrls.length > 0) {
        rawImgs = ch.photoUrls;
      } else if (ch.type === 'vk_article' && ch.url) {
        const art = await mangaHubExtractVkArticleDirect(ch.url);
        rawImgs = art.pages || [];
      } else if (ch.type === 'vk_album' && ch.url) {
        const albM = ch.url.match(/\/album(-?\d+)_(\d+)/i);
        const tk = String(vkToken || VK_DEFAULT_SERVICE_TOKEN || '').trim();
        if (albM && tk) {
          const p = new URLSearchParams({ v: VK_API_VERSION, access_token: tk, owner_id: albM[1], album_id: albM[2], count: '200' });
          const r = await fetch(`https://api.vk.com/method/photos.get?${p.toString()}`);
          const j = await r.json().catch(() => null);
          rawImgs = Array.isArray(j?.response?.items) ? j.response.items.map(vkPickBestPhotoUrl).filter(Boolean) : [];
        }
        if (!rawImgs.length) {
          rawImgs = await vkExtractAlbumPhotosGuest(ch.url);
        }
      } else if (ch.type === 'telegraph' && ch.url) {
        const tgArt = await mangaHubExtractTelegraphChapter(ch.url);
        rawImgs = tgArt.pages || [];
      } else if (ch.url) {
        const appRes = await mangaHubExtractMiniAppOrGeneric(ch.url, tgInitData);
        rawImgs = appRes.pages || [];
      }

      if (!rawImgs.length) {
        report.errors.push(`Глава ${seq}: страницы не найдены`);
        continue;
      }

      const storedPages = await mirrorPagesInParallel(
        rawImgs,
        (p) => `${targetManga.id}_sc${seq}_p${p + 1}`,
        refUrl,
        { preferLinkBots: true, pauseMs: 160 }
      );

      if (!storedPages.length) {
        report.errors.push(`Глава ${seq}: не удалось сохранить страницы в Telegram`);
        continue;
      }

      const cleanTitle = mangaHubCleanChapterTitle(ch.title || `Глава ${seq}`, seq);
      await mangaHubSaveChapterToDbAndSupabase(targetManga.id, targetManga.title, seq, cleanTitle, storedPages, sourceLabel);
      idx.existingNumbers.add(seq);
      if (seq > idx.maxSeq) idx.maxSeq = seq;
      report.addedChapters.push({ chapterNumber: seq, title: cleanTitle, pagesCount: storedPages.length });
      imported++;
    } catch (e) {
      report.errors.push(`Глава ${seq}: ${e.message || e}`);
    }
  }

  if (options.autoSync !== false && !mangaHubIsCompletedStatus(mangaStatus) && item.sourceUrl) {
    await pool.query(
      `INSERT INTO public.manga_hub_tracked (manga_id, title, source_name, source_url, cover, manga_status, known_chapters, auto_sync, last_synced_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,NOW(),NOW())
       ON CONFLICT (manga_id) DO UPDATE SET source_url = EXCLUDED.source_url, manga_status = EXCLUDED.manga_status, known_chapters = GREATEST(public.manga_hub_tracked.known_chapters, EXCLUDED.known_chapters), last_synced_at = NOW()`,
      [targetManga.id, targetManga.title, sourceLabel, item.sourceUrl, targetManga.cover || '', mangaStatus, idx.maxSeq]
    ).catch(() => {});
  }

  return report;
}

// Маршрут импорта из ВК / Telegram / Telegraph / Telegram Mini App (поддерживает selectedItem из каталога)
app.post('/api/manga-hub/social-import', async (req, res) => {
  try {
    const body = req.body || {};
    let report;
    if (body.selectedItem && typeof body.selectedItem === 'object') {
      report = await mangaHubImportSelectedSocialItem(body.selectedItem, {
        mangaId: body.mangaId || body.manga_id || '',
        mangaTitle: body.mangaTitle || '',
        mangaStatus: body.mangaStatus || body.selectedItem.mangaStatus || 'Онгоинг',
        vkToken: body.vkToken || body.serviceToken || '',
        tgInitData: body.tgInitData || body.initData || '',
        autoSync: body.autoSync !== false,
        maxChapters: body.maxChapters || 30,
      });
    } else {
      report = await mangaHubRunSocialImport({
        url: body.url || body.sourceUrl || '',
        mangaId: body.mangaId || body.manga_id || '',
        mangaTitle: body.mangaTitle || body.title || '',
        mangaStatus: body.mangaStatus || body.status || 'Онгоинг',
        chapterNumber: body.chapterNumber ?? body.chapter_number ?? null,
        vkToken: body.vkToken || body.serviceToken || '',
        tgInitData: body.tgInitData || body.initData || '',
        autoSync: body.autoSync !== false,
        maxChapters: body.maxChapters || 20,
      });
    }
    return res.json({ success: true, report });
  } catch (err) {
    console.error('POST /api/manga-hub/social-import:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка импорта из ВК / Telegram / Mini App' });
  }
});

// Маршрут проверки одной выбранной главы с сайтом-источником (при расхождении страниц — перезаписывает главу заново)
app.post('/api/manga-hub/verify-chapter', async (req, res) => {
  try {
    await ensureMangaHubTables();
    await ensureVkMangaAndChaptersSchema();

    const body = req.body || {};
    const mangaId = String(body.mangaId || body.manga_id || '').trim();
    const chapterNumber = Math.max(0, Number(body.chapterNumber ?? body.chapter_number ?? 1));
    const forceRewrite = Boolean(body.forceRewrite);

    if (!mangaId) {
      return res.status(400).json({ success: false, error: 'Не указан mangaId' });
    }

    const mangaRes = await pool.query('SELECT id, title, cover FROM public.mangas WHERE id::text = $1 LIMIT 1', [mangaId]);
    const mangaRow = mangaRes.rows[0] || { id: mangaId, title: String(body.mangaTitle || 'Манга'), cover: '' };

    const chapRes = await pool.query(
      'SELECT id, chapter_number, title, pages, source_library FROM public.chapters WHERE manga_id::text = $1 AND chapter_number = $2 LIMIT 1',
      [mangaId, chapterNumber]
    );
    const existingChap = chapRes.rows[0] || null;
    let existingPages = existingChap?.pages || [];
    if (typeof existingPages === 'string') {
      try { existingPages = JSON.parse(existingPages); } catch { existingPages = []; }
    }
    if (!Array.isArray(existingPages)) existingPages = [];
    const validExistingPages = existingPages.filter((p) => typeof p === 'string' && p.trim().length > 5);

    const trackedRes = await pool.query('SELECT * FROM public.manga_hub_tracked WHERE manga_id::text = $1 LIMIT 1', [mangaId]);
    const tracked = trackedRes.rows[0] || null;
    const sourceUrl = mangaHubSafeUrl(body.sourceUrl || tracked?.source_url || '');
    const sourceName = tracked?.source_name || (sourceUrl ? mangaHubDetectSourceName(sourceUrl) : 'Источник');

    // 1. Ищем точный URL главы (из тела запроса, кэша ссылок или парсинга карточки тайтла)
    let chapterUrl = mangaHubSafeUrl(body.chapterUrl || '');
    if (!chapterUrl) {
      const linkRes = await pool.query(
        'SELECT chapter_url FROM public.manga_hub_chapter_links WHERE manga_id::text = $1 AND chapter_number = $2 ORDER BY last_seen_at DESC LIMIT 1',
        [mangaId, chapterNumber]
      ).catch(() => ({ rows: [] }));
      if (linkRes.rows[0]?.chapter_url) {
        chapterUrl = mangaHubSafeUrl(linkRes.rows[0].chapter_url);
      }
    }

    let parsedManga = null;
    if (!chapterUrl) {
      if (!sourceUrl) {
        return res.status(404).json({
          success: false,
          error: 'У этого тайтла не сохранена ссылка на сайт-источник (manga_hub_tracked). Укажите URL источника или добавьте тайтл через Manga Hub.',
        });
      }
      const fetched = await mangaHubFetchHtml(sourceUrl);
      parsedManga = mangaHubExtractMangaFromPage(fetched.html, fetched.url, sourceName);
      if ((!parsedManga || !parsedManga.chapters || parsedManga.chapters.length === 0) && !fetched.viaBrowserProxy && BROWSER_PROXY_URL) {
        const proxied = await fetchHtmlViaBrowserProxy(sourceUrl, { scroll: true, priority: 10 }).catch(() => null);
        if (proxied && proxied.html) {
          parsedManga = mangaHubExtractMangaFromPage(proxied.html, proxied.url || sourceUrl, sourceName) || parsedManga;
        }
      }
      if (!parsedManga) {
        return res.status(404).json({ success: false, error: 'Не удалось загрузить страницу тайтла на источнике' });
      }

      const chaptersByNum = new Map();
      for (const ch of (parsedManga.chapters || [])) {
        if (ch && ch.chapterNumber != null && Number.isFinite(Number(ch.chapterNumber))) {
          const n = Math.floor(Number(ch.chapterNumber));
          if (n >= 0 && n <= 5000 && !chaptersByNum.has(n)) {
            chaptersByNum.set(n, { ...ch, chapterNumber: n });
          }
        }
      }
      const allLinksRes = await pool.query(
        'SELECT chapter_number, chapter_label, chapter_url FROM public.manga_hub_chapter_links WHERE manga_id::text = $1 AND chapter_number IS NOT NULL',
        [mangaId]
      ).catch(() => ({ rows: [] }));
      for (const lr of allLinksRes.rows) {
        const ln = Math.floor(Number(lr.chapter_number));
        if (ln >= 0 && ln <= 5000 && lr.chapter_url && !chaptersByNum.has(ln)) {
          chaptersByNum.set(ln, { chapter: lr.chapter_label || `Глава ${ln}`, chapterNumber: ln, chapterUrl: lr.chapter_url });
        }
      }

      const prevRef = chaptersByNum.get(chapterNumber - 1)?.chapterUrl || chaptersByNum.get(1)?.chapterUrl || null;
      const foundChap = await mangaHubFindNextSequentialChapter(
        parsedManga,
        chaptersByNum,
        chapterNumber,
        prevRef,
        Number(parsedManga.totalChapters || tracked?.known_chapters || 0),
        mangaId
      );
      if (foundChap && foundChap.chapterUrl) {
        chapterUrl = foundChap.chapterUrl;
      }
    }

    if (!chapterUrl) {
      return res.status(404).json({
        success: false,
        error: `Глава ${chapterNumber} не найдена на сайте-источнике (${sourceName}).`,
      });
    }

    // 2. Извлекаем актуальные страницы главы с сайта-источника
    const sourcePages = await mangaHubExtractChapterPageImages(chapterUrl, parsedManga?.cover || mangaRow.cover || '');
    if (!sourcePages.length) {
      return res.status(404).json({
        success: false,
        error: `На сайте-источнике (${chapterUrl}) не найдено страниц для Главы ${chapterNumber} (возможно, глава закрыта подпиской).`,
      });
    }

    // 3. Проверяем корректность текущих страниц в БД
    const hasBrokenOrExternal = validExistingPages.some((p) => !p.startsWith('/api/proxy-image') && !p.startsWith('/uploads/'));
    const hasDuplicates = new Set(validExistingPages).size !== validExistingPages.length;
    const countMismatch = validExistingPages.length !== sourcePages.length;
    const needsRewrite = forceRewrite || !existingChap || validExistingPages.length <= 2 || countMismatch || hasBrokenOrExternal || hasDuplicates;

    if (!needsRewrite) {
      return res.json({
        success: true,
        status: 'ok',
        repaired: false,
        chapterNumber,
        chapterUrl,
        oldPagesCount: validExistingPages.length,
        newPagesCount: validExistingPages.length,
        sourcePagesCount: sourcePages.length,
        pages: validExistingPages,
        message: `Глава ${chapterNumber} проверена: ${validExistingPages.length} стр. совпадают с источником, перезапись не требуется.`,
      });
    }

    // 4. Перезаписываем всю главу заново с источника в Telegram и БД
    const storedPages = await mirrorPagesInParallel(
      sourcePages,
      (p) => `${mangaId}_ch${chapterNumber}_fix_p${p + 1}`,
      chapterUrl,
      { preferLinkBots: true, pauseMs: 140 }
    );
    if (!storedPages.length) {
      return res.status(500).json({ success: false, error: 'Не удалось перезалить страницы в Telegram' });
    }

    const cleanTitle = mangaHubCleanChapterTitle(existingChap?.title || `Глава ${chapterNumber}`, chapterNumber);
    await mangaHubSaveChapterToDbAndSupabase(mangaId, mangaRow.title, chapterNumber, cleanTitle, storedPages, sourceName);

    await pool.query(
      `INSERT INTO public.manga_hub_chapter_links (manga_id, chapter_key, chapter_label, chapter_number, source_name, source_url, chapter_url, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (manga_id, chapter_key, chapter_url) DO UPDATE SET last_seen_at = NOW()`,
      [mangaId, `n:${chapterNumber}`, cleanTitle, chapterNumber, sourceName, sourceUrl || chapterUrl, chapterUrl]
    ).catch(() => {});

    const reasons = [];
    if (countMismatch) reasons.push(`было ${validExistingPages.length} стр., на источнике ${sourcePages.length}`);
    if (hasBrokenOrExternal) reasons.push('найдены битые/внешние ссылки');
    if (hasDuplicates) reasons.push('найдены дубликаты страниц');
    if (forceRewrite && !reasons.length) reasons.push('принудительная перезапись');

    return res.json({
      success: true,
      status: 'repaired',
      repaired: true,
      chapterNumber,
      chapterUrl,
      oldPagesCount: validExistingPages.length,
      newPagesCount: storedPages.length,
      sourcePagesCount: sourcePages.length,
      pages: storedPages,
      message: `Глава ${chapterNumber} перезаписана (${reasons.join(', ') || 'исправлена'})! Теперь ${storedPages.length} стр.`,
    });
  } catch (err) {
    console.error('POST /api/manga-hub/verify-chapter:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка проверки главы' });
  }
});

// Маршрут починки битых глав (исправляет названия "Следующая глава →" / "Последняя: глава N" и ставит на перекачку главы с <= 2 стр.)
app.post('/api/manga-hub/repair-chapters', async (_req, res) => {
  try {
    await ensureMangaHubTables();
    await ensureVkMangaAndChaptersSchema();

    const { rows: allChaps } = await pool.query('SELECT id, manga_id, chapter_number, title, pages FROM public.chapters ORDER BY manga_id, chapter_number ASC');
    let renamedCount = 0;
    const brokenMangaIds = new Set();

    for (const ch of allChaps) {
      let pagesArr = ch.pages;
      if (typeof pagesArr === 'string') { try { pagesArr = JSON.parse(pagesArr); } catch { pagesArr = []; } }
      const pagesCount = Array.isArray(pagesArr) ? pagesArr.filter(Boolean).length : 0;

      if (mangaHubIsBadChapterTitle(ch.title)) {
        const cleanTitle = mangaHubCleanChapterTitle(ch.title, ch.chapter_number);
        await pool.query('UPDATE public.chapters SET title = $2 WHERE id::text = $1', [String(ch.id), cleanTitle]);
        await syncMangaAndChapterToSupabaseGateway(null, {
          manga_id: String(ch.manga_id),
          chapter_number: Number(ch.chapter_number),
          title: cleanTitle,
          pages: Array.isArray(pagesArr) ? pagesArr : [],
        });
        renamedCount++;
      }
      if (pagesCount <= 2) {
        brokenMangaIds.add(String(ch.manga_id));
      }
    }

    let requeuedMangas = 0;
    if (brokenMangaIds.size > 0) {
      const { rows: trackedRows } = await pool.query(
        'SELECT * FROM public.manga_hub_tracked WHERE manga_id::text = ANY($1::text[])',
        [Array.from(brokenMangaIds)]
      );
      for (const tr of trackedRows) {
        try {
          await mangaHubEnqueueDownloadJob({
            sourceUrl: tr.source_url,
            sourceName: tr.source_name,
            title: tr.title,
            cover: tr.cover,
            mangaStatus: tr.manga_status,
            totalChapters: tr.known_chapters,
            mangaId: tr.manga_id,
            autoSync: !mangaHubIsCompletedStatus(tr.manga_status),
          });
          requeuedMangas++;
        } catch (_) {}
      }
    }

    return res.json({
      success: true,
      renamedChapters: renamedCount,
      brokenMangasFound: brokenMangaIds.size,
      requeuedMangas,
    });
  } catch (err) {
    console.error('POST /api/manga-hub/repair-chapters:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка починки глав' });
  }
});

// --- Полная очистка БД и Supabase от манги и глав с не-русским переводом ---
app.post('/api/admin/cleanup-non-russian', async (_req, res) => {
  try {
    await ensureVkMangaAndChaptersSchema();
    const { rows: allChapters } = await pool.query('SELECT id, manga_id, chapter_number, title FROM public.chapters');
    const nonRuChapterIds = [];
    const nonRuChapterRefs = [];
    const ruCountByManga = new Map();

    for (const ch of allChapters) {
      if (!mcityIsRussianChapter(ch)) {
        nonRuChapterIds.push(ch.id);
        nonRuChapterRefs.push({ manga_id: String(ch.manga_id), chapter_number: Number(ch.chapter_number) });
      } else {
        const mid = String(ch.manga_id);
        ruCountByManga.set(mid, (ruCountByManga.get(mid) || 0) + 1);
      }
    }

    if (nonRuChapterIds.length > 0) {
      await pool.query('DELETE FROM public.chapters WHERE id::text = ANY($1::text[])', [nonRuChapterIds.map(String)]);
      if (SUPABASE_GATEWAY_URL && SUPABASE_GATEWAY_KEY) {
        const headers = { apikey: SUPABASE_GATEWAY_KEY, Authorization: `Bearer ${SUPABASE_GATEWAY_KEY}` };
        for (const ref of nonRuChapterRefs) {
          await fetch(
            `${SUPABASE_GATEWAY_URL}/rest/v1/chapters?manga_id=eq.${encodeURIComponent(ref.manga_id)}&chapter_number=eq.${encodeURIComponent(String(ref.chapter_number))}`,
            { method: 'DELETE', headers }
          ).catch(() => {});
        }
      }
    }

    const { rows: allMangas } = await pool.query('SELECT id, title, description FROM public.mangas');
    const nonRuMangaIds = [];
    const deletedMangaTitles = [];

    for (const m of allMangas) {
      const mid = String(m.id);
      const ruChCount = ruCountByManga.get(mid) || 0;
      if (!mcityIsRussianManga(m, ruChCount)) {
        nonRuMangaIds.push(mid);
        deletedMangaTitles.push(m.title || mid);
      } else {
        await pool.query('UPDATE public.mangas SET chapters_count = $2 WHERE id::text = $1', [mid, ruChCount]).catch(() => {});
      }
    }

    if (nonRuMangaIds.length > 0) {
      await pool.query('DELETE FROM public.chapters WHERE manga_id::text = ANY($1::text[])', [nonRuMangaIds]).catch(() => {});
      await pool.query('DELETE FROM public.mangas WHERE id::text = ANY($1::text[])', [nonRuMangaIds]);
      await pool.query('DELETE FROM public.manga_hub_tracked WHERE manga_id::text = ANY($1::text[])', [nonRuMangaIds]).catch(() => {});
      if (SUPABASE_GATEWAY_URL && SUPABASE_GATEWAY_KEY) {
        const headers = { apikey: SUPABASE_GATEWAY_KEY, Authorization: `Bearer ${SUPABASE_GATEWAY_KEY}` };
        for (const mid of nonRuMangaIds) {
          await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/chapters?manga_id=eq.${encodeURIComponent(mid)}`, { method: 'DELETE', headers }).catch(() => {});
          await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/mangas?id=eq.${encodeURIComponent(mid)}`, { method: 'DELETE', headers }).catch(() => {});
        }
      }
    }

    return res.json({
      success: true,
      deletedChapters: nonRuChapterIds.length,
      deletedMangas: nonRuMangaIds.length,
      deletedMangaTitles: deletedMangaTitles.slice(0, 50),
    });
  } catch (err) {
    console.error('POST /api/admin/cleanup-non-russian:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка очистки не-русского контента' });
  }
});

// --- JSON 404 для всех неизвестных /api/* маршрутов ---
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// --- Глобальный обработчик ошибок в JSON ---
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// --- Автозапуск и периодический импорт yamiko.me (1 манга на 1 бота, макс. 3 бота, 4-й бот свободен) ---
const yamikoAutoImportFlag = String(process.env.YAMIKO_AUTO_IMPORT ?? 'false').trim().toLowerCase();
if (yamikoAutoImportFlag === 'true' || yamikoAutoImportFlag === '1' || yamikoAutoImportFlag === 'yes') {
  const autoStartUrl = String(process.env.YAMIKO_START_URL || 'https://yamiko.me/catalog').trim();
  const autoMaxMangas = Math.max(1, Math.min(50, Number(process.env.YAMIKO_MAX_MANGAS || 9) || 9));
  const autoMaxChapters = Math.max(1, Math.min(200, Number(process.env.YAMIKO_MAX_CHAPTERS || 40) || 40));
  const autoMaxCatalogPages = Math.max(1, Math.min(10, Number(process.env.YAMIKO_MAX_CATALOG_PAGES || 2) || 2));
  const autoIntervalMin = Math.max(15, Math.min(1440, Number(process.env.YAMIKO_AUTO_INTERVAL_MINUTES || 180) || 180));

  const triggerYamikoAutoCycle = () => {
    runYamikoImport({
      urls: [autoStartUrl],
      maxMangas: autoMaxMangas,
      maxCatalogPages: autoMaxCatalogPages,
      maxChapters: autoMaxChapters,
    }).then((rep) => {
      if (rep && !rep.skipped) {
        console.log(`[Yamiko Auto-Import Done] Новых глав: ${rep.addedChapters?.length || 0}, пропущено: ${rep.skippedDuplicateChapters || 0}, ошибок: ${rep.errors?.length || 0}`);
      }
    }).catch((err) => {
      console.error('[Yamiko Auto-Import]:', err && err.message ? err.message : err);
    });
  };

  console.log(`[Yamiko Auto-Import] АКТИВЕН | URL: ${autoStartUrl} | maxMangas=${autoMaxMangas}, maxChapters=${autoMaxChapters}, интервал=${autoIntervalMin} мин.`);
  setTimeout(() => {
    triggerYamikoAutoCycle();
    const ymTimer = setInterval(triggerYamikoAutoCycle, autoIntervalMin * 60_000);
    if (typeof ymTimer.unref === 'function') ymTimer.unref();
  }, 5000);
}

app.listen(PORT, () => {
  console.log(`[Server 2 Uploader] Listening on port ${PORT} | Active TG bots: ${TG_ACTIVE_BOTS.length} (${TG_ACTIVE_BOTS.map(b => '#' + b.botIndex).join(', ') || 'none'}) | BrowserProxy: ${BROWSER_PROXY_URL || 'not configured'}`);
});
