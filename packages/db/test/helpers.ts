import pg from "pg";
import { migrate } from "../src/migrate";

export const OWNER_URL = process.env.TEST_OWNER_URL ?? "postgres://postgres@%2Ftmp:54329/cinemind_test";
export const APP_URL = process.env.TEST_APP_URL ?? "postgres://cinemind_app@%2Ftmp:54329/cinemind_test";

export async function freshDb(): Promise<{ owner: pg.Pool; app: pg.Pool }> {
  const admin = new pg.Client({ connectionString: OWNER_URL.replace("/cinemind_test", "/postgres") });
  await admin.connect();
  await admin.query("DROP DATABASE IF EXISTS cinemind_test WITH (FORCE)");
  await admin.query("CREATE DATABASE cinemind_test");
  await admin.end();
  await migrate(OWNER_URL);
  return { owner: new pg.Pool({ connectionString: OWNER_URL }), app: new pg.Pool({ connectionString: APP_URL }) };
}
