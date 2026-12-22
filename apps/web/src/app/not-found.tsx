import Link from "next/link";

export default function NotFound() {
  return (
    <div className="container not-found">
      <h1>Page not found</h1>
      <p>The page you followed doesn&apos;t exist, or it moved.</p>
      <Link href="/" className="btn btn-primary">
        Back to the home page
      </Link>
    </div>
  );
}
