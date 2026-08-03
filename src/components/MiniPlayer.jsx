import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Play, ExternalLink, X, AlertTriangle } from "lucide-react";

/* ------------------------------------------------------------------ *
 * Palette + type. Defined once here so the component drops into any
 * page without inheriting whatever the host app is using.
 * ------------------------------------------------------------------ */
const Style = () => (
  <style>{`
    @import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,600&family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap');
    .vibe-root {
      --bg:      #E9EBE4;
      --card:    #F6F7F3;
      --ink:     #1F2420;
      --muted:   #6B7268;
      --line:    #D2D6CB;
      --accent:  #3F5E8C;
      --flag:    #A6552F;
      --display: 'Fraunces', Georgia, serif;
      --body:    'IBM Plex Sans', system-ui, sans-serif;
      --mono:    'IBM Plex Mono', ui-monospace, monospace;
      font-family: var(--body);
      color: var(--ink);
    }
    .vibe-root *:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    @media (prefers-reduced-motion: reduce) {
      .vibe-root * { transition: none !important; animation: none !important; }
    }
  `}</style>
);

/* ------------------------------------------------------------------ *
 * IFrame Player API loader.
 *
 * Loads the script once per page and resolves when YT is ready. The
 * API calls window.onYouTubeIframeAPIReady exactly once globally, so
 * we chain onto any handler that already exists rather than clobber
 * it.
 * ------------------------------------------------------------------ */
let ytPromise = null;

function loadYouTubeAPI() {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (ytPromise) return ytPromise;

  ytPromise = new Promise((resolve, reject) => {
    if (window.YT && window.YT.Player) {
      resolve(window.YT);
      return;
    }

    const prior = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prior === "function") prior();
      resolve(window.YT);
    };

    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const s = document.createElement("script");
      s.src = "https://www.youtube.com/iframe_api";
      s.async = true;
      s.onerror = () => reject(new Error("iframe-api-blocked"));
      document.head.appendChild(s);
    }

    setTimeout(() => reject(new Error("iframe-api-timeout")), 10000);
  });

  return ytPromise;
}

/* Error codes the player reports. 101 and 150 are the same thing:
 * the uploader disallowed embedding. 100 means the video is gone or
 * private. Everything else is a genuine playback fault. */
const EMBED_BLOCKED = new Set([101, 150]);
const VIDEO_GONE = new Set([100]);

/* ------------------------------------------------------------------ *
 * Player context — one shared player instance for the whole page.
 *
 * The YouTube API terms allow only one auto-playing player per page,
 * so a single docked instance that swaps videoIds is both compliant
 * and cheaper than mounting an iframe per result.
 * ------------------------------------------------------------------ */
const PlayerContext = createContext(null);

export function usePlayer() {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error("usePlayer must be used inside <PlayerProvider>");
  return ctx;
}

export function PlayerProvider({ children, onEmbedBlocked }) {
  const [current, setCurrent] = useState(null); // the track being played
  const [blocked, setBlocked] = useState(() => new Set()); // videoIds proven unembeddable
  const [status, setStatus] = useState("idle"); // idle | loading | playing | paused | error
  const [fault, setFault] = useState(null);

  /* The player lives in a detached div created once, outside React's tree.
   *
   * This is not a style choice. YT.Player REPLACES its host element with an
   * iframe, so if React owned that node it would try to reconcile a DOM it no
   * longer recognises and throw removeChild errors on unmount. Worse, moving
   * an iframe between parents reloads it, which would restart playback every
   * time the open card changed.
   *
   * So React renders an empty slot per card, and the shell is appended into
   * whichever slot is active. One iframe, one player, moved rather than
   * recreated — which also keeps the "one auto-playing player per page" rule
   * the YouTube terms impose. */
  const shellRef = useRef(null);
  const hostRef = useRef(null);
  const playerRef = useRef(null);
  const pendingRef = useRef(null);
  const slotsRef = useRef(new Map());

  if (typeof document !== "undefined" && !shellRef.current) {
    const shell = document.createElement("div");
    shell.style.width = "100%";
    /* 200px is the floor the YouTube terms require for an embedded player
     * with controls visible. Do not shrink it. */
    shell.style.height = "200px";
    shell.style.background = "#000";
    const host = document.createElement("div");
    host.style.width = "100%";
    host.style.height = "100%";
    shell.appendChild(host);
    shellRef.current = shell;
    hostRef.current = host;
  }

  /** A card registers its slot so the shell can be moved into it. */
  const registerSlot = useCallback((videoId, node) => {
    if (node) slotsRef.current.set(videoId, node);
    else slotsRef.current.delete(videoId);
  }, []);

  const markBlocked = useCallback(
    (videoId) => {
      setBlocked((prev) => {
        if (prev.has(videoId)) return prev;
        const next = new Set(prev);
        next.add(videoId);
        return next;
      });
      // Write the flag back to the server cache so this video is never
      // attempted again, by this user or any other.
      if (onEmbedBlocked) onEmbedBlocked(videoId);
    },
    [onEmbedBlocked]
  );

  const play = useCallback(
    (track) => {
      if (blocked.has(track.videoId)) return; // render as a link instead
      /* Clicking the track that is already open closes it. Opening a
       * different one implicitly closes the first, because there is only ever
       * one shell and it moves. */
      if (current && current.videoId === track.videoId) {
        if (playerRef.current && playerRef.current.stopVideo) playerRef.current.stopVideo();
        setCurrent(null);
        setStatus("idle");
        setFault(null);
        return;
      }
      setCurrent(track);
      setFault(null);
      setStatus("loading");

      if (playerRef.current && playerRef.current.loadVideoById) {
        playerRef.current.loadVideoById(track.videoId);
      } else {
        pendingRef.current = track.videoId;
      }
    },
    [blocked, current]
  );

  const close = useCallback(() => {
    if (playerRef.current && playerRef.current.stopVideo) {
      playerRef.current.stopVideo();
    }
    setCurrent(null);
    setStatus("idle");
    setFault(null);
  }, []);

  /* Relocate the shell into the active card. Runs after render, so the slot
   * the card just rendered exists by now. */
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (!current) {
      if (shell.parentNode) shell.parentNode.removeChild(shell);
      return;
    }
    const slot = slotsRef.current.get(current.videoId);
    if (slot && shell.parentNode !== slot) slot.appendChild(shell);
  }, [current]);

  /* Build the player the first time something is queued. */
  useEffect(() => {
    if (!current || playerRef.current || !hostRef.current) return;

    let cancelled = false;

    loadYouTubeAPI()
      .then((YT) => {
        if (cancelled || !YT || !hostRef.current) return;

        playerRef.current = new YT.Player(hostRef.current, {
          width: "100%",
          height: "100%",
          videoId: pendingRef.current || current.videoId,
          playerVars: {
            playsinline: 1, // don't hijack fullscreen on iOS
            rel: 0,
            origin: window.location.origin,
          },
          events: {
            onReady: (e) => e.target.playVideo(),
            onStateChange: (e) => {
              if (e.data === window.YT.PlayerState.PLAYING) setStatus("playing");
              else if (e.data === window.YT.PlayerState.PAUSED) setStatus("paused");
              else if (e.data === window.YT.PlayerState.ENDED) setStatus("idle");
            },
            onError: (e) => {
              const id = pendingRef.current || (current && current.videoId);
              if (EMBED_BLOCKED.has(e.data)) {
                markBlocked(id);
                setFault("blocked");
              } else if (VIDEO_GONE.has(e.data)) {
                setFault("gone");
              } else {
                setFault("playback");
              }
              setStatus("error");
            },
          },
        });
      })
      .catch(() => {
        setStatus("error");
        setFault("api");
      });

    return () => {
      cancelled = true;
    };
  }, [current, markBlocked]);

  /* Tear the player down only when the component unmounts. */
  useEffect(() => {
    return () => {
      if (playerRef.current && playerRef.current.destroy) {
        playerRef.current.destroy();
        playerRef.current = null;
      }
    };
  }, []);

  const value = useMemo(
    () => ({ current, play, close, status, fault, blocked, markBlocked, registerSlot }),
    [current, play, close, status, fault, blocked, markBlocked, registerSlot]
  );

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>;
}

/**
 * The in-card player region.
 *
 * Renders an empty div the provider appends the shared shell into, plus the
 * chrome. Chrome sits BELOW the player, never on top of it: the YouTube terms
 * prohibit overlaying the player, and the 200px floor lives on the shell.
 */
export function PlayerPanel({ track }) {
  const { current, close, status, fault, registerSlot } = usePlayer();
  const isCurrent = current && current.videoId === track.videoId;
  const slotRef = useRef(null);

  useEffect(() => {
    if (!isCurrent) return undefined;
    registerSlot(track.videoId, slotRef.current);
    return () => registerSlot(track.videoId, null);
  }, [isCurrent, track.videoId, registerSlot]);

  if (!isCurrent) return null;

  return (
    <div
      className="vibe-root"
      style={{
        marginTop: 10,
        border: "1px solid var(--line)",
        borderRadius: 3,
        overflow: "hidden",
        background: "var(--card)",
      }}
    >
      <div ref={slotRef} style={{ width: "100%", background: "#000", minHeight: 200 }} />

      {status === "error" ? (
        <div style={{ padding: "12px 12px 14px", textAlign: "center" }}>
          <AlertTriangle size={18} style={{ color: "var(--flag)" }} />
          <p style={{ fontSize: 13, margin: "8px 0 0", color: "var(--muted)" }}>
            {faultCopy(fault)}
          </p>
          <a
            href={watchUrl(track.videoId)}
            target="_blank"
            rel="noopener"
            style={{
              fontFamily: "var(--mono)",
              fontSize: 12,
              color: "var(--accent)",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              marginTop: 8,
            }}
          >
            Open on YouTube <ExternalLink size={12} />
          </a>
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            padding: "6px 8px",
            borderTop: "1px solid var(--line)",
          }}
        >
          <button
            onClick={close}
            aria-label="Close player"
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
              color: "var(--muted)",
              padding: 4,
              display: "flex",
            }}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

function faultCopy(fault) {
  switch (fault) {
    case "blocked":
      return "This upload can't be embedded. Watch it on YouTube instead.";
    case "gone":
      return "This video is private or has been removed.";
    case "api":
      return "The YouTube player didn't load. Check for a blocker.";
    default:
      return "Playback stopped unexpectedly.";
  }
}

const watchUrl = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;

/* ------------------------------------------------------------------ *
 * Result card.
 *
 * Three states, decided in this order:
 *   1. no videoId          -> search link (costs zero API quota)
 *   2. embeddable === false -> watch link
 *   3. otherwise            -> playable
 *
 * The thumbnail is the play trigger, so it stays at or above the
 * 120x70 minimum the terms require for click-to-play thumbnails.
 * ------------------------------------------------------------------ */
export function TrackCard({ track }) {
  const { play, current, status, blocked } = usePlayer();

  const unplayable =
    !track.videoId || track.embeddable === false || blocked.has(track.videoId);
  const isCurrent = current && current.videoId === track.videoId;

  const href = track.videoId
    ? watchUrl(track.videoId)
    : `https://www.youtube.com/results?search_query=${encodeURIComponent(
        `${track.artist} ${track.title}`
      )}`;

  return (
    <article
      className="vibe-root"
      style={{
        display: "block",
        padding: 12,
        background: "var(--card)",
        border: "1px solid var(--line)",
        borderLeft: isCurrent ? "3px solid var(--accent)" : "1px solid var(--line)",
        borderRadius: 3,
        alignItems: "flex-start",
      }}
    >
      <Style />

      <div style={{ display: "flex", gap: 14, alignItems: "flex-start" }}>
      {unplayable ? (
        <a
          href={href}
          target="_blank"
          rel="noopener"
          style={{ flexShrink: 0, display: "block", position: "relative" }}
          aria-label={`Open ${track.title} on YouTube`}
        >
          <Thumb track={track} dimmed />
          <span
            style={{
              position: "absolute",
              right: 4,
              bottom: 4,
              background: "var(--card)",
              borderRadius: 2,
              padding: 3,
              display: "flex",
            }}
          >
            <ExternalLink size={12} style={{ color: "var(--ink)" }} />
          </span>
        </a>
      ) : (
        <button
          onClick={() => play(track)}
          style={{
            flexShrink: 0,
            padding: 0,
            border: "none",
            background: "none",
            cursor: "pointer",
            position: "relative",
            display: "block",
          }}
          aria-label={`Play ${track.title}`}
        >
          <Thumb track={track} />
          <span
            style={{
              position: "absolute",
              right: 4,
              bottom: 4,
              background: "var(--card)",
              borderRadius: 2,
              padding: 3,
              display: "flex",
            }}
          >
            <Play size={12} style={{ color: "var(--ink)" }} fill="currentColor" />
          </span>
        </button>
      )}

      <div style={{ minWidth: 0, flex: 1 }}>
        <h3
          style={{
            fontFamily: "var(--display)",
            fontSize: 17,
            fontWeight: 600,
            margin: 0,
            lineHeight: 1.2,
          }}
        >
          {track.title}
        </h3>
        <p
          style={{
            fontFamily: "var(--mono)",
            fontSize: 11.5,
            color: "var(--muted)",
            margin: "3px 0 0",
          }}
        >
          {track.artist}
        </p>

        {/* Why it matched — the whole point of the app, so it's the
            thing the card gives the most room to. */}
        {track.matchedOn && track.matchedOn.length > 0 && (
          <ul
            style={{
              listStyle: "none",
              display: "flex",
              flexWrap: "wrap",
              gap: 5,
              padding: 0,
              margin: "9px 0 0",
            }}
          >
            {track.matchedOn.map((tag) => (
              <li
                key={tag}
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: 10.5,
                  letterSpacing: "0.02em",
                  color: "var(--accent)",
                  border: "1px solid var(--line)",
                  borderRadius: 2,
                  padding: "2px 6px",
                }}
              >
                {tag}
              </li>
            ))}
          </ul>
        )}

        {unplayable && (
          <p
            style={{
              fontFamily: "var(--mono)",
              fontSize: 10.5,
              color: "var(--flag)",
              margin: "8px 0 0",
            }}
          >
            {track.videoId ? "Embedding disabled" : "Not resolved — search YouTube"}
          </p>
        )}

        {isCurrent && status === "playing" && (
          <p
            style={{
              fontFamily: "var(--mono)",
              fontSize: 10.5,
              color: "var(--accent)",
              margin: "8px 0 0",
            }}
          >
            Now playing
          </p>
        )}
      </div>
      </div>

      <PlayerPanel track={track} />
    </article>
  );
}

/* 160x90 keeps well clear of the 120x70 thumbnail minimum. */
function Thumb({ track, dimmed }) {
  const src = track.videoId
    ? `https://i.ytimg.com/vi/${track.videoId}/mqdefault.jpg`
    : null;

  return (
    <span
      style={{
        display: "block",
        width: 160,
        height: 90,
        background: "var(--line)",
        borderRadius: 2,
        overflow: "hidden",
        opacity: dimmed ? 0.55 : 1,
      }}
    >
      {src && (
        <img
          src={src}
          alt=""
          width={160}
          height={90}
          loading="lazy"
          style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
        />
      )}
    </span>
  );
}

/* ------------------------------------------------------------------ *
 * Quota meter.
 *
 * There is no endpoint that reports remaining quota, so `used` has to
 * come from your own counter. Google resets the daily allowance at
 * midnight Pacific, which is why the reset is shown as a countdown
 * rather than a local clock time.
 * ------------------------------------------------------------------ */
export function QuotaMeter({ used, limit = 10000 }) {
  const [resetsIn, setResetsIn] = useState(() => untilPacificMidnight());

  useEffect(() => {
    const t = setInterval(() => setResetsIn(untilPacificMidnight()), 60000);
    return () => clearInterval(t);
  }, []);

  const pct = Math.min(100, Math.round((used / limit) * 100));
  const spent = pct >= 100;
  const tone = spent ? "var(--flag)" : pct > 80 ? "var(--flag)" : "var(--accent)";

  return (
    <div className="vibe-root" style={{ maxWidth: 320 }}>
      <Style />
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          fontFamily: "var(--mono)",
          fontSize: 11,
          color: "var(--muted)",
          marginBottom: 5,
        }}
      >
        <span style={{ color: "var(--ink)" }}>
          {used.toLocaleString()} / {limit.toLocaleString()} units
        </span>
        <span>resets in {resetsIn}</span>
      </div>

      <div
        style={{ height: 3, background: "var(--line)", borderRadius: 2, overflow: "hidden" }}
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Daily YouTube API quota used"
      >
        <div
          style={{
            width: `${pct}%`,
            height: "100%",
            background: tone,
            transition: "width 300ms ease",
          }}
        />
      </div>

      <p style={{ fontSize: 11.5, color: "var(--muted)", margin: "7px 0 0" }}>
        {spent
          ? "Search is paused until reset. Recommendations still work — new ones open as YouTube links instead of playing here."
          : "Playback is free. Only resolving a new song to a video costs quota."}
      </p>
    </div>
  );
}

function untilPacificMidnight() {
  const now = new Date();
  const pacific = new Date(
    now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" })
  );
  const next = new Date(pacific);
  next.setHours(24, 0, 0, 0);
  const mins = Math.max(0, Math.round((next - pacific) / 60000));
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
}

/* ------------------------------------------------------------------ *
 * Demo
 * ------------------------------------------------------------------ */
const SAMPLE = [
  {
    videoId: "dQw4w9WgXcQ",
    title: "Never Gonna Give You Up",
    artist: "Rick Astley",
    embeddable: true,
    matchedOn: ["synthpop", "80s", "upbeat"],
  },
  {
    videoId: "kJQP7kiw5Fk",
    title: "Despacito",
    artist: "Luis Fonsi",
    embeddable: false,
    matchedOn: ["latin pop", "summer"],
  },
  {
    videoId: null,
    title: "Unresolved Track",
    artist: "Some Artist",
    embeddable: null,
    matchedOn: ["melancholic", "shoegaze", "reverb-heavy"],
  },
];

export default function Demo() {
  const [used, setUsed] = useState(7400);

  return (
    <PlayerProvider
      onEmbedBlocked={(videoId) => {
        // In the real app: PATCH /api/tracks/:videoId { embeddable: false }
        console.log("cache as unembeddable:", videoId);
      }}
    >
      <div
        className="vibe-root"
        style={{ background: "var(--bg)", minHeight: "100vh", padding: "36px 20px 260px" }}
      >
        <Style />
        <div style={{ maxWidth: 620, margin: "0 auto" }}>
          <h1
            style={{
              fontFamily: "var(--display)",
              fontSize: 34,
              fontWeight: 400,
              margin: "0 0 6px",
              letterSpacing: "-0.01em",
            }}
          >
            Recommendations
          </h1>
          <p style={{ color: "var(--muted)", fontSize: 14, margin: "0 0 26px" }}>
            Matched on lyrics and mood, not artist.
          </p>

          <div style={{ marginBottom: 30 }}>
            <QuotaMeter used={used} />
          </div>

          <div style={{ display: "grid", gap: 10 }}>
            {SAMPLE.map((t) => (
              <TrackCard key={t.title} track={t} />
            ))}
          </div>

          <button
            onClick={() => setUsed((u) => Math.min(10000, u + 900))}
            style={{
              marginTop: 22,
              fontFamily: "var(--mono)",
              fontSize: 11,
              padding: "7px 11px",
              background: "transparent",
              border: "1px solid var(--line)",
              borderRadius: 2,
              cursor: "pointer",
              color: "var(--muted)",
            }}
          >
            simulate quota spend
          </button>
        </div>
      </div>
    </PlayerProvider>
  );
}
