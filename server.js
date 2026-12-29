'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('node:fs');
const routes = require('./src/routes');
const { CONFIG } = require('./src/config');

// ---------- Process-level crash guards ----------
// Any unhandled stream/request error would otherwise crash the whole process
// (Node default). Log it + stay alive instead.
const CRASH_LOG = (process.env.TMPDIR || '/tmp') + '/koddo-proxy.log';
function crashLog(line) {
  try { fs.appendFileSync(CRASH_LOG, new Date().toISOString() + ' ' + line + '\n'); } catch {}
}
process.on('uncaughtException', (err) => {
  crashLog('UNCAUGHT ' + (err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : String(err)));
});
process.on('unhandledRejection', (reason) => {
  crashLog('UNHANDLED_REJECTION ' + (reason && reason.stack ? String(reason.stack).split('\n').slice(0, 4).join(' | ') : String(reason)));
});

const app = express();
app.disable('x-powered-by');
app.use(cors({ origin: true }));
app.use(routes);

// bắt lỗi rẻ nhánh
app.use((err, req, res, next) => {
  console.error('[server]', err.message);
  if (!res.headersSent) res.status(500).json({ err: 'internal error' });
});

app.listen(CONFIG.port, () => {
  console.log(`\n🎬 VietStream addon đang chạy.`);
  console.log(`   Manifest (dán vào Nuvio/Stremio): http://localhost:${CONFIG.port}/manifest.json`);
  console.log(`   Trang chủ: http://localhost:${CONFIG.port}/\n`);
});
