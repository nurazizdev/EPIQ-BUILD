import Link from "next/link";
import { LogoMark } from "./icons";

export function SiteHeader() {
  return (
    <header className="site-header">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <div className="container">
        <Link href="/" className="brand" aria-label="EPIQ BUILD home">
          <LogoMark className="brand-mark" />
          EPIQ BUILD
        </Link>
        <nav className="nav" aria-label="Main">
          <Link href="/#how" className="nav-optional">
            How it works
          </Link>
          <Link href="/reports/">Reports</Link>
          <Link href="/#companies" className="nav-optional">
            For companies
          </Link>
          <Link href="/#waitlist" className="btn btn-primary btn-sm">
            Join the waitlist
          </Link>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="container">
        <span>© 2026 EPIQ BUILD. Software engineering, judged in production conditions.</span>
        <nav aria-label="Footer">
          <Link href="/#how">How it works</Link>
          <Link href="/reports/">Reports</Link>
          <Link href="/#waitlist">Waitlist</Link>
        </nav>
      </div>
    </footer>
  );
}
