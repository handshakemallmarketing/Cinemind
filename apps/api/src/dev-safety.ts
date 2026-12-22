// The development entrypoint resets a database. Fail closed before any client
// is constructed unless the operator has opted into a locally isolated run.
export function assertIsolatedDevReset(env: NodeJS.ProcessEnv, owner: string, app: string): void {
  if (env.NODE_ENV === "production" || env.CINEMIND_ISOLATED_DEV !== "1") {
    throw new Error("Development database reset requires explicit isolated development mode and is disabled in production");
  }
  const parse = (input: string) => {
    const u = new URL(input);
    if (!["postgres:", "postgresql:"].includes(u.protocol) ||
        !["127.0.0.1", "localhost", "[::1]", "%2Ftmp", "%2ftmp"].includes(u.hostname) ||
        u.pathname !== "/cinemind_dev" || u.search || u.hash) {
      throw new Error("Development reset is restricted to a local cinemind_dev database, without connection overrides");
    }
    return u;
  };
  const a = parse(owner), b = parse(app);
  if (a.hostname !== b.hostname || a.port !== b.port) throw new Error("Development owner/app connections must target the same isolated database");
}
