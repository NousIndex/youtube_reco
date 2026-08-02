/** @type {import('next').NextConfig} */
const nextConfig = {
  /* Deliberately no `headers()` entry setting Referrer-Policy.
   *
   * The YouTube IFrame Player API validates the embed against the Referer
   * header. The browser default, strict-origin-when-cross-origin, sends the
   * origin cross-site and is what the player needs. Tightening this to
   * no-referrer or same-origin makes every embed fail with an opaque error
   * that looks like a player bug. Don't add one. */
};

export default nextConfig;
