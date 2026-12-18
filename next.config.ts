import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep browser source maps off in production so internal comments,
  // ops endpoints, and billing notes are not shipped in public .js.map files.
  productionBrowserSourceMaps: false,
  async headers() {
    return [
      {
        source: "/.well-known/apple-app-site-association",
        headers: [
          { key: "Content-Type", value: "application/json" },
          { key: "Cache-Control", value: "public, max-age=3600" },
        ],
      },
    ];
  },
};

export default nextConfig;
