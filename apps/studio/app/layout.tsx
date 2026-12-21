import type { ReactNode } from "react";

export const metadata = { title: "Cinemind studio" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#0e0f12", color: "#e8e8ea", fontFamily: "system-ui, sans-serif" }}>
        <a href="#main" style={{ position: "absolute", left: -999 }}>Skip to main content</a>
        <header style={{ padding: "12px 20px", borderBottom: "1px solid #2a2c33" }}><strong>Cinemind</strong></header>
        <main id="main" style={{ padding: 20, maxWidth: 1100 }}>{children}</main>
      </body>
    </html>
  );
}
