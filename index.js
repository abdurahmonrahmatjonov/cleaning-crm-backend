import { config } from './src/config.js';
import { openDb, seed } from './src/db.js';
import { createApp } from './src/app.js';
import { nowDateTime } from './src/utils/time.js';

const db = openDb();
seed(db, { now: nowDateTime() });

const server = createApp(db).listen(config.port, () => {
  console.log(`NewCRM API listening on http://localhost:${config.port}`);
});

const shutdown = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // chat event streams never end by themselves; don't let them hold up a clean exit (and the last backup sync)
  setTimeout(() => server.closeAllConnections(), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
