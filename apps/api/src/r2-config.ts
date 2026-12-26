// The R2 settings, read from the environment. Kept apart from the client so that reading them (and refusing a wrong one at start-up)
// does not need the S3 library loaded.
export type R2Config = { accountId: string; bucket: string; accessKeyId: string; secretAccessKey: string };

export class R2ConfigError extends Error {}

// Settings come from the environment and are never printed: an error names the setting that is wrong, not its value.
export function r2ConfigFromEnv(env: Record<string, string | undefined>): R2Config {
  const need = (name: string) => { const v = env[name]?.trim(); if (!v) throw new R2ConfigError(`${name} is not set`); return v; };
  const accountId = need("R2_ACCOUNT_ID"), bucket = need("R2_BUCKET");
  if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new R2ConfigError("R2_ACCOUNT_ID must be the 32-character account id from the Cloudflare dashboard");
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new R2ConfigError("R2_BUCKET must be a bucket name: 3 to 63 lowercase letters, digits or hyphens");
  return { accountId, bucket, accessKeyId: need("R2_ACCESS_KEY_ID"), secretAccessKey: need("R2_SECRET_ACCESS_KEY") };
}

// True when anything R2 was set at all, even half of it, so a half-set R2 is reported instead of being ignored.
export const R2_NAMES = ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
export const anyR2Set = (env: Record<string, string | undefined>) => R2_NAMES.some((n) => !!env[n]?.trim());
