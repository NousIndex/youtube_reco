"use client";

/* Phase 1 harness.
 *
 * Exercises the three TrackCard states and the real onEmbedBlocked write path
 * against stubbed data, so the player is proven before anything depends on it.
 *
 * This file carries the "use client" directive rather than MiniPlayer.jsx —
 * importing a module from a client component pulls it into the client bundle,
 * so MiniPlayer.jsx stays exactly as delivered. */

import { useState } from "react";
import { PlayerProvider, QuotaMeter, TrackCard } from "./MiniPlayer";

/* One stub per branch of TrackCard's decision order:
 *   videoId + embeddable  -> plays inline
 *   embeddable === false  -> watch link
 *   videoId === null      -> search link, costs no quota */
const STUBS = [
  {
    videoId: "5qap5aO4i9A",
    title: "stub — embeddable",
    artist: "Phase 1 harness",
    embeddable: true,
    matchedOn: ["plays inline", "dock opens"],
  },
  {
    videoId: "kJQP7kiw5Fk",
    title: "stub — embedding disabled",
    artist: "Phase 1 harness",
    embeddable: false,
    matchedOn: ["renders as watch link"],
  },
  {
    videoId: null,
    title: "stub — unresolved",
    artist: "Phase 1 harness",
    embeddable: null,
    matchedOn: ["search link", "zero quota"],
  },
];

export default function DemoBoard({ used, limit, dbError }) {
  const [log, setLog] = useState([]);

  async function handleEmbedBlocked(videoId) {
    setLog((l) => [...l, `POST /api/embed-blocked ${videoId}`]);
    try {
      const res = await fetch("/api/embed-blocked", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoId }),
      });
      setLog((l) => [...l, res.ok ? `cached ${videoId}` : `failed ${res.status}`]);
    } catch (err) {
      setLog((l) => [...l, `failed ${err.message}`]);
    }
  }

  return (
    <PlayerProvider onEmbedBlocked={handleEmbedBlocked}>
      <div
        className="vibe-root"
        style={{ background: "#E9EBE4", minHeight: "100vh", padding: "40px 20px 280px" }}
      >
        <div style={{ maxWidth: 620, margin: "0 auto" }}>
          <h1 style={{ fontFamily: "var(--display)", fontSize: 30, fontWeight: 400, margin: "0 0 6px" }}>
            Player harness
          </h1>
          <p style={{ color: "var(--muted)", fontSize: 14, margin: "0 0 26px" }}>
            Stubbed data. Verifies the player, the card states and the
            unembeddable write-back.
          </p>

          {dbError && (
            <p
              style={{
                fontFamily: "var(--mono)",
                fontSize: 11.5,
                color: "#A6552F",
                border: "1px solid #D2D6CB",
                borderRadius: 3,
                padding: "9px 11px",
                margin: "0 0 22px",
                lineHeight: 1.5,
              }}
            >
              Postgres unavailable — quota shown as 0. {dbError}
            </p>
          )}

          <div style={{ marginBottom: 30 }}>
            <QuotaMeter used={used} limit={limit} />
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            {STUBS.map((t) => (
              <TrackCard key={t.title} track={t} />
            ))}
          </div>

          {log.length > 0 && (
            <ul
              style={{
                listStyle: "none",
                padding: "12px 14px",
                margin: "24px 0 0",
                border: "1px solid #D2D6CB",
                borderRadius: 3,
                fontFamily: "var(--mono)",
                fontSize: 11,
                color: "var(--muted)",
                display: "grid",
                gap: 4,
              }}
            >
              {log.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </PlayerProvider>
  );
}
