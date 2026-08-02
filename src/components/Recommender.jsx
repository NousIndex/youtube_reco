"use client";

/* The app's real surface: paste a playlist, get recommendations that play.
 *
 * Renders through MiniPlayer's exports rather than reimplementing any of it —
 * PlayerProvider owns the single docked player (one auto-playing player per
 * page is a terms requirement), TrackCard already handles the three states,
 * and QuotaMeter already explains what quota means to a user who never asked
 * about APIs. */

import { useState } from "react";
import { PlayerProvider, QuotaMeter, TrackCard } from "./MiniPlayer";

const LANGUAGE_NAMES = { en: "English", ja: "Japanese", zh: "Chinese", ko: "Korean" };

export default function Recommender({ initialQuota, quotaLimit }) {
  const [url, setUrl] = useState("");
  const [state, setState] = useState("idle"); // idle | running | done | error
  const [error, setError] = useState(null);
  const [data, setData] = useState(null);
  const [quota, setQuota] = useState(initialQuota);

  async function run(e) {
    e.preventDefault();
    if (!url.trim() || state === "running") return;

    setState("running");
    setError(null);
    setData(null);

    try {
      const res = await fetch("/api/recommend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playlistUrl: url, limit: 24 }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? `request failed (${res.status})`);
        setState("error");
        return;
      }
      setData(json);
      if (json.quota) setQuota(json.quota.used);
      setState("done");
    } catch (err) {
      setError(err.message);
      setState("error");
    }
  }

  /* Written back to the shared cache so no user is offered this dead result
   * again — the pre-check misses region blocks, which only surface on play. */
  async function handleEmbedBlocked(videoId) {
    try {
      await fetch("/api/embed-blocked", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoId }),
      });
    } catch {
      /* the player already fell back to a link; this is bookkeeping */
    }
  }

  const languages = data?.profile?.languages ?? {};
  const langSummary = Object.entries(languages)
    .sort((a, b) => b[1] - a[1])
    .map(([code, share]) => `${LANGUAGE_NAMES[code] ?? code} ${Math.round(share * 100)}%`)
    .join(" · ");

  return (
    <PlayerProvider onEmbedBlocked={handleEmbedBlocked}>
      <div
        className="vibe-root"
        style={{ background: "var(--bg)", minHeight: "100vh", padding: "44px 20px 300px" }}
      >
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <h1
            style={{
              fontFamily: "var(--display)",
              fontSize: 34,
              fontWeight: 400,
              margin: "0 0 6px",
              letterSpacing: "-0.01em",
            }}
          >
            Playlist vibe recommender
          </h1>
          <p style={{ color: "var(--muted)", fontSize: 14, margin: "0 0 26px" }}>
            Matched on lyrics, mood and texture.
          </p>

          <form onSubmit={run} style={{ display: "flex", gap: 8, marginBottom: 14 }}>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://www.youtube.com/playlist?list=..."
              aria-label="YouTube playlist URL"
              style={{
                flex: 1,
                minWidth: 0,
                fontFamily: "var(--mono)",
                fontSize: 12.5,
                padding: "9px 11px",
                border: "1px solid var(--line)",
                borderRadius: 3,
                background: "var(--card)",
                color: "var(--ink)",
              }}
            />
            <button
              type="submit"
              disabled={state === "running" || !url.trim()}
              style={{
                fontFamily: "var(--mono)",
                fontSize: 12.5,
                padding: "9px 15px",
                border: "1px solid var(--line)",
                borderRadius: 3,
                background: state === "running" ? "var(--line)" : "var(--accent)",
                color: state === "running" ? "var(--muted)" : "#fff",
                cursor: state === "running" ? "default" : "pointer",
              }}
            >
              {state === "running" ? "working…" : "go"}
            </button>
          </form>

          {state === "running" && (
            <p style={{ fontSize: 13, color: "var(--muted)", lineHeight: 1.5, margin: "0 0 22px" }}>
              Reading the playlist, working out its vibe, then finding matches. A
              playlist seen before returns in seconds; a new one takes several
              minutes, and long ones can exceed the server limit.
            </p>
          )}

          {error && (
            <p
              style={{
                fontFamily: "var(--mono)",
                fontSize: 12,
                color: "var(--flag)",
                border: "1px solid var(--line)",
                borderRadius: 3,
                padding: "10px 12px",
                margin: "0 0 22px",
                lineHeight: 1.5,
              }}
            >
              {error}
            </p>
          )}

          <div style={{ marginBottom: 28 }}>
            <QuotaMeter used={quota} limit={quotaLimit} />
          </div>

          {data && (
            <>
              <div
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: 11.5,
                  color: "var(--muted)",
                  borderTop: "1px solid var(--line)",
                  paddingTop: 14,
                  marginBottom: 18,
                  lineHeight: 1.7,
                }}
              >
                <div>
                  {data.profile.playlistSize} tracks in · {data.profile.seeds} seeds ·{" "}
                  {data.profile.candidates} candidates considered
                </div>
                {langSummary && <div>language: {langSummary}</div>}
                {data.profile.tags.length > 0 && (
                  <div>sounds like: {data.profile.tags.slice(0, 6).join(", ")}</div>
                )}
                {data.stats.searched > 0 && (
                  <div>
                    {data.stats.searched} video lookups spent · {data.stats.fromCache} from
                    cache
                    {data.stats.quotaStopped ? " · quota reached, rest are links" : ""}
                  </div>
                )}
              </div>

              <div style={{ display: "grid", gap: 10 }}>
                {data.tracks.map((t) => (
                  <TrackCard key={`${t.artist}|${t.title}`} track={t} />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </PlayerProvider>
  );
}
