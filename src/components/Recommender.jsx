"use client";

/* The app's real surface: paste a playlist, get recommendations that play.
 *
 * Renders through MiniPlayer's exports rather than reimplementing any of it —
 * PlayerProvider owns the single docked player (one auto-playing player per
 * page is a terms requirement), TrackCard already handles the three states,
 * and QuotaMeter already explains what quota means to a user who never asked
 * about APIs.
 *
 * Work runs as a resumable job, not a request. A cold playlist needs 300-560s
 * against a 300s function ceiling, so the client creates a job and then drives
 * it by polling: each poll advances the job by one bounded tick. Every tick is
 * idempotent and cache-backed, so a dropped poll costs time and nothing else. */

import { useCallback, useRef, useState } from "react";
import { PlayerProvider, QuotaMeter, TrackCard } from "./MiniPlayer";

const LANGUAGE_NAMES = { en: "English", ja: "Japanese", zh: "Chinese", ko: "Korean" };

/* How many of the ~100 ranked songs one page shows.
 *
 * Not a display choice — a quota one. Turning a ranked song into something
 * playable costs a `search.list` at 100 units against a 10,000/day budget
 * shared by the whole site, so rendering all 100 at once could spend the
 * entire day on one visitor. A page is the window; the rest stay ranked and
 * cached until asked for. Paging back is free: resolutions are cached
 * permanently, so a page already seen costs nothing to see again. */
const PAGE_SIZE = 24;

/**
 * Parse a response that is *supposed* to be JSON but might not be.
 *
 * A timeout or crash returns an HTML error page, and calling res.json() on
 * that throws `Unexpected token 'A', "An error o"...` — which buries the real
 * failure behind a parser complaint. Read the text first, then decide.
 */
async function safeJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
    return {
      error:
        `The server returned ${res.status} ${res.statusText || ""} instead of data` +
        (snippet ? `: ${snippet}` : "."),
    };
  }
}

/** Shared look for the three paging controls, so only their state differs. */
function pageButton(disabled, primary) {
  return {
    fontFamily: "var(--mono)",
    fontSize: 12,
    padding: "8px 13px",
    border: "1px solid var(--line)",
    borderRadius: 3,
    background: primary && !disabled ? "var(--accent)" : "transparent",
    color: primary && !disabled ? "#fff" : "var(--muted)",
    opacity: disabled ? 0.5 : 1,
    cursor: disabled ? "default" : "pointer",
  };
}

export default function Recommender({ initialQuota, quotaLimit }) {
  const [url, setUrl] = useState("");
  const [state, setState] = useState("idle"); // idle | running | done | error
  const [error, setError] = useState(null);
  const [data, setData] = useState(null);
  const [progress, setProgress] = useState(null);
  const [quota, setQuota] = useState(initialQuota);
  const cancelled = useRef(false);

  const launch = useCallback(
    async ({ offset = 0, refresh = false } = {}) => {
      if (!url.trim() || state === "running") return;

      cancelled.current = false;
      setState("running");
      setError(null);
      if (refresh) setData(null);
      setProgress({ label: "Starting", done: 0, total: 0 });

      try {
        const created = await fetch("/api/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ playlistUrl: url, limit: PAGE_SIZE, offset, refresh }),
        });
        const job = await safeJson(created);
        if (!created.ok || !job.id) {
          setError(job.error ?? `could not start (${created.status})`);
          setState("error");
          return;
        }

        /* Drive the job. Each POST advances it by one tick; there is no
         * background worker on Hobby, so the poll is the worker. */
        for (let i = 0; i < 400; i++) {
          if (cancelled.current) return;

          const res = await fetch(`/api/jobs/${job.id}`, { method: "POST" });
          const s = await safeJson(res);

          if (s.error && !s.status) {
            setError(s.error);
            setState("error");
            return;
          }
          setProgress({ label: s.label, done: s.done, total: s.total });

          if (s.status === "error") {
            setError(s.error ?? "the job failed");
            setState("error");
            return;
          }
          if (s.status === "done" && s.result) {
            setData(s.result);
            if (s.result.quota) setQuota(s.result.quota.used);
            setProgress(null);
            setState("done");
            return;
          }
        }
        setError("gave up after 400 ticks — something is not progressing");
        setState("error");
      } catch (err) {
        setError(err.message);
        setState("error");
      }
    },
    [url, state]
  );

  const run = useCallback(
    (e) => {
      e.preventDefault();
      launch({ offset: 0, refresh: false });
    },
    [launch]
  );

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

  /* Where the visible page sits in the stored ranking. The server wraps the
   * window rather than running dry, so the last page can spill past the end —
   * say it plainly instead of printing "97–120 of 100". */
  const depth = data?.depth ?? 0;
  const offset = data?.offset ?? 0;
  const shown = data?.tracks?.length ?? 0;
  const spill = depth > 0 ? Math.max(0, offset + shown - depth) : 0;
  const pageCount = depth > 0 ? Math.ceil(depth / PAGE_SIZE) : 0;
  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const atStart = offset === 0;
  const atEnd = depth > 0 && offset + PAGE_SIZE >= depth;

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
            Song Discovery
          </h1>
          <p style={{ color: "var(--muted)", fontSize: 14, margin: "0 0 26px" }}>
            Matched on lyrics, mood and texture.
          </p>

          <form onSubmit={run} style={{ display: "flex", gap: 8, marginBottom: 14 }}>
            <input
              value={url}
              onChange={(ev) => setUrl(ev.target.value)}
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

          {progress && (
            <div style={{ margin: "0 0 22px" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontFamily: "var(--mono)",
                  fontSize: 11.5,
                  color: "var(--muted)",
                  marginBottom: 5,
                }}
              >
                <span style={{ color: "var(--ink)" }}>{progress.label}…</span>
                {progress.total > 0 && (
                  <span>
                    {progress.done} / {progress.total}
                  </span>
                )}
              </div>
              <div
                style={{ height: 3, background: "var(--line)", borderRadius: 2, overflow: "hidden" }}
                role="progressbar"
                aria-valuenow={progress.total ? Math.round((progress.done / progress.total) * 100) : 0}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Progress"
              >
                <div
                  style={{
                    width: progress.total ? `${Math.min(100, (progress.done / progress.total) * 100)}%` : "12%",
                    height: "100%",
                    background: "var(--accent)",
                    transition: "width 400ms ease",
                  }}
                />
              </div>
              <p style={{ fontSize: 12, color: "var(--muted)", margin: "8px 0 0", lineHeight: 1.5 }}>
                A playlist nobody has run before takes several minutes. One seen
                before returns in seconds. Leave this tab open — closing it pauses
                the job rather than losing it.
              </p>
            </div>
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
                {depth > 0 && (
                  <div>
                    showing {offset + 1}–{offset + shown - spill}
                    {spill > 0 ? ` and 1–${spill}` : ""} of {depth} ranked · page {page} of{" "}
                    {pageCount}
                  </div>
                )}
                {data.stats.searched > 0 && (
                  <div>
                    {data.stats.searched} video lookups spent · {data.stats.fromCache} from cache
                    {data.stats.quotaStopped ? " · quota reached, rest are links" : ""}
                  </div>
                )}
              </div>

              <div style={{ display: "grid", gap: 10 }}>
                {data.tracks.map((t) => (
                  <TrackCard key={`${t.artist}|${t.title}`} track={t} />
                ))}
              </div>

              {/* The list is deterministic and cached, so the same playlist
                  always shows the same songs, and a page is a window into the
                  stored ranking. Paging moves the window in both directions —
                  nothing is recomputed either way, and going back costs no
                  quota at all because those videos are already resolved.
                  "Start over" is the only thing that recomputes, and the only
                  way to pick up songs added to the playlist. */}
              <nav
                aria-label="Recommendation pages"
                style={{
                  display: "flex",
                  gap: 8,
                  marginTop: 18,
                  flexWrap: "wrap",
                  alignItems: "center",
                }}
              >
                <button
                  onClick={() => launch({ offset: Math.max(0, offset - PAGE_SIZE) })}
                  disabled={state === "running" || atStart}
                  style={pageButton(state === "running" || atStart, false)}
                >
                  ← back
                </button>
                <button
                  onClick={() => launch({ offset: atEnd ? 0 : offset + PAGE_SIZE })}
                  disabled={state === "running"}
                  style={pageButton(state === "running", true)}
                >
                  {atEnd ? "back to the top" : "discover more →"}
                </button>
                <button
                  onClick={() => launch({ offset: 0, refresh: true })}
                  disabled={state === "running"}
                  style={{
                    ...pageButton(state === "running", false),
                    border: "1px solid transparent",
                    marginLeft: "auto",
                  }}
                >
                  start over
                </button>
              </nav>
            </>
          )}
        </div>
      </div>
    </PlayerProvider>
  );
}
