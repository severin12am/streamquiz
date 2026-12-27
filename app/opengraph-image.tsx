import { ImageResponse } from "next/og";

export const alt =
  "WhoSmarter — party trivia game and multiplayer quiz with friends";
export const size = {
  width: 1200,
  height: 630,
};
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          background: "#eef3ec",
          padding: "72px",
          color: "#1d2b27",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "16px",
            color: "#2f7d77",
            fontSize: 28,
            fontWeight: 700,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
          }}
        >
          Live party trivia
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          <div
            style={{
              display: "flex",
              fontSize: 92,
              fontWeight: 700,
              letterSpacing: "-0.04em",
              lineHeight: 1,
            }}
          >
            WhoSmarter
          </div>
          <div
            style={{
              display: "flex",
              fontSize: 36,
              color: "#50605a",
              lineHeight: 1.3,
              maxWidth: 920,
            }}
          >
            Multiplayer quiz with friends. Any topic. iPhone or browser.
          </div>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            fontSize: 26,
            color: "#2f7d77",
          }}
        >
          <div style={{ display: "flex" }}>whosmarter.com</div>
          <div style={{ display: "flex" }}>No guest accounts</div>
        </div>
      </div>
    ),
    { ...size },
  );
}
