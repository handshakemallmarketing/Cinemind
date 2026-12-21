// The studio reaches the API through same-origin /api so the session never crosses sites.
export default {
  experimental: { externalDir: true },
  async rewrites() { return [{ source: "/api/:path*", destination: `${process.env.API_URL ?? "http://127.0.0.1:4000"}/:path*` }]; },
};
