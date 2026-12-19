'use strict';

require('./src/env').loadDotEnv();

const express = require('express');
const cors = require('cors');
const routes = require('./src/routes');
const { CONFIG } = require('./src/config');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cors({ origin: true }));
app.use(routes);

// bắt lỗi rẻ nhánh
app.use((err, req, res, next) => {
  console.error('[server]', err.message);
  if (!res.headersSent) res.status(500).json({ err: 'internal error' });
});

const server = app.listen(CONFIG.port, () => {
  console.log(`\n🎬 VietStream addon đang chạy.`);
  console.log(`   Manifest (dán vào Nuvio/Stremio): http://localhost:${CONFIG.port}/manifest.json`);
  console.log(`   Trang chủ: http://localhost:${CONFIG.port}/\n`);
  if (typeof routes.warmUp === 'function') routes.warmUp();
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
