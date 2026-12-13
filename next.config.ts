import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep browser source maps off in production so internal comments,
  // ops endpoints, and billing notes are not shipped in public .js.map files.
  productionBrowserSourceMaps: false,
};

export default nextConfig;
