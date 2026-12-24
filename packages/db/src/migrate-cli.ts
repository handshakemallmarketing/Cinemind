// Brings a database up to date: `OWNER_DATABASE_URL=... pnpm tsx packages/db/src/migrate-cli.ts`.
// If APP_DB_PASSWORD is set it also sets the app account's password, so a hosted database can be made ready in one step without
// the password being typed anywhere. It needs the database's owner account, because the app's own account is not allowed to change the schema. It never prints the address.
import { migrate, setAppRolePassword } from "./migrate";

const url = process.env.OWNER_DATABASE_URL;
if (!url) { console.error("Cannot migrate: OWNER_DATABASE_URL is not set. It is the address of the database for its owner account, not the app's account."); process.exit(1); }
try {
  await migrate(url); console.log("The database is up to date.");
  if (process.env.APP_DB_PASSWORD) { await setAppRolePassword(url, process.env.APP_DB_PASSWORD); console.log("The app account's password is set."); }
}
catch (e) { console.error(`Migration stopped: ${(e as Error).message}`); process.exit(1); }
