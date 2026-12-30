import { afterAll } from 'vitest';
import { releaseAbandonedTestDbLocks } from './test-db-lock';

// NG-663: vitest.config.mts runs this file before every test file. Its afterAll ends the test-DB lock
// connections a file opened and did not release (a beforeAll that timed out while queued for a lock).
// A file that released its locks has nothing left here, so this does nothing for it.
afterAll(async () => {
  await releaseAbandonedTestDbLocks();
});
