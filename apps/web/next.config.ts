import type { NextConfig } from "next";

// A fully static site: Netlify serves apps/web/out as plain files, no server functions.
const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
};

export default nextConfig;
