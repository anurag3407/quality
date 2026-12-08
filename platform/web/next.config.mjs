// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

/** @type {import('next').NextConfig} */
const isStaticExport = process.env.NEXT_OUTPUT_MODE === "export";

const nextConfig = {
  output: isStaticExport ? "export" : "standalone",
  ...(isStaticExport
    ? { images: { unoptimized: true } }
    : {
        async rewrites() {
          const apiBase = process.env.API_INTERNAL_URL || "http://localhost:8080";
          return [
            {
              source: "/api/:path*",
              destination: `${apiBase}/api/:path*`,
            },
          ];
        },
      }),
};

export default nextConfig;
