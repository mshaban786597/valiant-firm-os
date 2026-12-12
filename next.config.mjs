/** @type {import('next').NextConfig} */
// The build script is `next build --webpack`: on Hostinger shared hosting the
// Turbopack build cannot start its CSS worker process and stops at globals.css
// (build 01a217b4, 2026-11-26). `next dev` still uses Turbopack.
const nextConfig = {
  // Outside Vercel (for example shared hosting) a build has few processes and
  // little memory to spare: collect page data with one worker instead of one
  // per CPU, or the host kills the build.
  ...(process.env.VERCEL ? {} : { experimental: { cpus: 1 } }),
  // The app serves its few images as they are. The image optimizer is not
  // used, and the proxy (src/proxy.ts) refuses its endpoint, so it cannot be reached.
  images: { unoptimized: true },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // The microphone is allowed for this site's own pages only: the Assistant's "ask by voice" needs it.
          // With microphone=() the browser refused it everywhere, so the button could never listen.
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
