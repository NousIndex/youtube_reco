import Link from "next/link";

/* Phase 1 landing. Deliberately does not render a playlist input yet — an
 * input that accepts a URL and does nothing is worse than no input. The real
 * one arrives with Phase 2 ingest. */
export default function Home() {
  return (
    <main
      style={{
        maxWidth: 620,
        margin: "0 auto",
        padding: "72px 20px",
        fontFamily: "system-ui, sans-serif",
        color: "#1F2420",
      }}
    >
      <h1 style={{ fontSize: 32, fontWeight: 400, margin: "0 0 8px" }}>
        Playlist vibe recommender
      </h1>
      <p style={{ color: "#6B7268", fontSize: 15, lineHeight: 1.5, margin: "0 0 28px" }}>
        Matched on lyrics, mood and texture — not on artist.
      </p>

      <p style={{ fontSize: 14, lineHeight: 1.6, margin: "0 0 20px" }}>
        Phase 1 scaffold. The player, the quota meter and the database round-trip
        are wired and verifiable; ingest is not built yet.
      </p>

      <Link
        href="/demo"
        style={{
          fontFamily: "ui-monospace, monospace",
          fontSize: 13,
          color: "#3F5E8C",
        }}
      >
        Open the player harness →
      </Link>
    </main>
  );
}
