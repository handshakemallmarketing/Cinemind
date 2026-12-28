import { mkdirSync } from "node:fs";
import { FsStorage, type Storage } from "./storage";
import { ObjectStorage } from "./object-storage";
import { R2ObjectClient, R2StartupError } from "./r2-client";
import { anyR2Set, r2ConfigFromEnv, R2ConfigError } from "./r2-config";

// One way to open file storage, used by the API and by the standalone worker, so both services address the same files the same way.
// A folder on one machine cannot be shared between two Railway services, so in a hosted environment a folder is refused and the process
// stops at start-up instead of running with files that the other service can never see.
export class StorageConfigError extends Error {}
export const isHosted = (env: Record<string, string | undefined>) => env.CM_HOSTED === "1" || !!env.RAILWAY_ENVIRONMENT_ID || !!env.RAILWAY_ENVIRONMENT_NAME;

export async function openStorage(env: Record<string, string | undefined>, o: { check?: boolean } = {}): Promise<{ storage: Storage; kind: "folder" | "r2" }> {
  const dir = env.STORE_DIR?.trim() || env.STORAGE_DIR?.trim() || undefined;
  if (anyR2Set(env)) {
    if (dir) throw new StorageConfigError("Both a storage folder and the R2 settings are set. Use one.");
    let cfg; try { cfg = r2ConfigFromEnv(env); } catch (e) { if (e instanceof R2ConfigError) throw new StorageConfigError(`${e.message}. R2 needs all four of R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.`); throw e; }
    const client = new R2ObjectClient(cfg);
    if (o.check !== false) { try { await client.checkReachable(); } catch (e) { if (e instanceof R2StartupError) throw new StorageConfigError(e.message); throw e; } }
    return { storage: new ObjectStorage(client), kind: "r2" };
  }
  if (isHosted(env)) throw new StorageConfigError("This is a hosted environment and the R2 settings are missing. A folder on one service cannot be seen by the other service, so nothing will start.");
  if (!dir) throw new StorageConfigError("Nowhere to keep files. Set STORE_DIR (a folder, for trying it out) or the four R2 settings.");
  mkdirSync(dir, { recursive: true });
  return { storage: new FsStorage(dir), kind: "folder" };
}
