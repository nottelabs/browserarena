import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "object-src 'none'",
  // React's development runtime uses eval() for call stacks. Production does not.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://railway.com",
  "font-src 'self' data:",
  "connect-src 'self'",
  // PostHog session replay compresses in a blob worker.
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "upgrade-insecure-requests",
].join('; ');

const nextConfig: NextConfig = {
  reactCompiler: true,
  // Static shell instantly, cached benchmark output shared across instances,
  // and full prefetches for links that opt in.
  cacheComponents: true,
  partialPrefetching: true,
  // The dev server is opened at 127.0.0.1 as well as localhost.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  // The app imports benchmark code from the repo root, which also holds a lockfile.
  turbopack: { root: new URL("..", import.meta.url).pathname },
  // CAPTCHA campaigns ship from the reviewed revision, including in previews.
  outputFileTracingIncludes: {
    "/stealth": ["../results/stealth/*.json"],
    "/captcha": ["../results/captcha/*.json"],
    "/api/captcha": ["../results/captcha/*.json"],
    "/provider/*": ["../results/captcha/*.json"],
    // Lists the lifecycle and throughput files that deployed functions fetch
    // from GitHub at this commit (lib/results-store.ts), and their daily
    // history, summarized at build time (lib/results-history.ts).
    "/*": [".results-index.json", ".results-history/*.json"],
  },
  // Deployed functions read these results from GitHub instead: proxy-get from
  // the published branch, lifecycle and throughput at the built commit. Bundled,
  // they would pass Vercel's 250 MB function limit.
  // Failure screenshots are never read by the site, only listed by path.
  outputFileTracingExcludes: {
    "/*": [
      "../results/proxy-get/**/*",
      "../results/hello-browser/**/*",
      "../results/browser-throughput/**/*",
      "../results/**/screenshots/**/*",
    ],
  },
  // PostHog's API paths end in a slash; do not redirect them.
  skipTrailingSlashRedirect: true,
  async redirects() {
    return [
      { source: "/proxy-get", destination: "/proxies", permanent: true },
      { source: "/browser-throughput", destination: "/throughput", permanent: true },
    ];
  },
  async rewrites() {
    // First-party PostHog proxy: the CSP only allows this origin, and ad
    // blockers ignore same-origin requests.
    return [
      { source: "/ingest/static/:path*", destination: "https://us-assets.i.posthog.com/static/:path*" },
      { source: "/ingest/array/:path*", destination: "https://us-assets.i.posthog.com/array/:path*" },
      { source: "/ingest/:path*", destination: "https://us.i.posthog.com/:path*" },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy,
          },
        ],
      },
      {
        // Only the empty benchmark document needs cross-origin country checks.
        // Keep the application-wide policy unchanged.
        source: "/api/proxy-get/bootstrap",
        headers: [{ key: "Content-Security-Policy", value:
          "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; img-src data:; connect-src 'self' https: http:" }],
      },
    ];
  },
};

export default nextConfig;
