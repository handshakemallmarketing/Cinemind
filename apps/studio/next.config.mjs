// The studio reaches the API through same-origin /api so the session never crosses sites.
// A second studio can run beside the first (the sign-in browser tests do) by naming its own build folder.
export default {
  distDir: process.env.STUDIO_DIST_DIR || ".next",
  experimental: { externalDir: true },
  async rewrites() { return [{ source: "/api/:path*", destination: `${process.env.API_URL ?? "http://127.0.0.1:4000"}/:path*` }]; },
};
