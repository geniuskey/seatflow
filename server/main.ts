import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { openDb } from './db.ts';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = resolve(process.env.SEATFLOW_DATA ?? join(root, 'data'));
const staticDir = resolve(process.env.SEATFLOW_STATIC ?? join(root, 'dist', 'web'));

const log = (msg: string) => console.log(`[seatflow] ${msg}`);
const db = openDb(join(dataDir, 'seatflow.db'));
const app = createApp({
  db,
  dataDir,
  staticDir,
  publicUrl: process.env.SEATFLOW_PUBLIC_URL,
  secureCookie: process.env.SEATFLOW_SECURE_COOKIE === '1',
  log,
});

const server = createServer(app.handle);
server.listen(port, host, () => log(`http://${host}:${port} (데이터: ${dataDir})`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    app.hub.close();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
