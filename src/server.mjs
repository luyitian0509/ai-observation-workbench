import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, DB_PATH, getDb, closeDb } from './db.mjs';
import { handleApi } from './api.mjs';
import { subscribe } from './events.mjs';
import { startWorker, stopWorker } from './jobs.mjs';
import { importSeed } from './importer.mjs';

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png'
};

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  let filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // 前端使用 hash 路由，未知路径回落到单页
    filePath = path.join(PUBLIC_DIR, 'index.html');
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': 'no-cache'
  });
  fs.createReadStream(filePath).pipe(res);
}

function handleSse(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  });
  res.write(`data: ${JSON.stringify({ type: 'hello', at: new Date().toISOString() })}\n\n`);
  const unsubscribe = subscribe(res);
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* ignore */ }
  }, 25000);
  heartbeat.unref?.();
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

getDb();
const empty = getDb().prepare('SELECT COUNT(*) AS c FROM task').get().c === 0;
if (empty) {
  const result = importSeed();
  console.log(`首次启动：已自动导入测试数据 ${result.total_inserted} 行（可重复点击“加载测试数据”，幂等）`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (url.pathname === '/api/events') {
    handleSse(req, res);
    return;
  }
  try {
    const handled = await handleApi(req, res, url);
    if (handled) return;
    serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('[server] error', err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: String(err.message ?? err) } }));
  }
});

server.listen(PORT, () => {
  startWorker();
  console.log(`\nAI 数据采集与分析工作台已启动`);
  console.log(`  地址：http://localhost:${PORT}`);
  console.log(`  数据库：${DB_PATH}`);
  console.log(`  模型模式：${(process.env.LLM_MODE ?? 'mock').toLowerCase()}（无密钥自动降级 Mock）\n`);
});

function shutdown() {
  stopWorker();
  server.close(() => {
    closeDb();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
