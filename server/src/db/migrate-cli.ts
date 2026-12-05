import { config } from '../config.js';
import { runMigrations } from './migrate.js';

runMigrations(config.databaseAdminUrl, (m) => console.log(m))
  .then((applied) => {
    console.log(applied.length ? `Applied ${applied.length} migration(s)` : 'Database is up to date');
    process.exit(0);
  })
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
