import type { ReactNode } from "react";
import "./studio.css";
import { AccountBar, AccountGate, AccountProvider } from "../components/Account";

export const metadata = { title: "Cinemind studio" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AccountProvider>
          <a className="skip" href="#main">Skip to main content</a>
          <header className="top"><strong>Cinemind</strong><AccountBar /></header>
          <div id="main"><AccountGate>{children}</AccountGate></div>
        </AccountProvider>
      </body>
    </html>
  );
}
