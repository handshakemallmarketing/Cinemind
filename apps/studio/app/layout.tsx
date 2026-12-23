import type { ReactNode } from "react";
import "./studio.css";

export const metadata = { title: "Cinemind studio" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">Skip to main content</a>
        <header className="top"><strong>Cinemind</strong></header>
        <div id="main">{children}</div>
      </body>
    </html>
  );
}
