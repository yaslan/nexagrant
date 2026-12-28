// Runs only the NexaGrant plan catalogue (NG-57 / NG-657) seed. Idempotent: re-running it
// upserts the same matrix and inserts missing prices; it does not touch other tables.
// Use this instead of the full `db:seed` when only the catalogue must reach a database.
import seedNexagrantCatalog from '../prisma/seed-nexagrant-catalog';

seedNexagrantCatalog()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
