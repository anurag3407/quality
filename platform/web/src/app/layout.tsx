// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "quality — AI Code Review Control Plane",
  description: "Multi-tenant CodeRabbit + Greptile-grade AI code review platform",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
