export const metadata = {
  title: "Playlist vibe recommender",
  description: "Paste a YouTube playlist, get songs that match its vibe.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#E9EBE4" }}>{children}</body>
    </html>
  );
}
