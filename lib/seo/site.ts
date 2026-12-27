export const SITE_URL = "https://whosmarter.com";
export const SITE_NAME = "WhoSmarter";
export const APP_STORE_ID = "6780852034";
export const APP_STORE_URL =
  "https://apps.apple.com/app/whosmarter-party-trivia/id6780852034";

export const HOME_TITLE =
  "WhoSmarter – Party Trivia Game & Multiplayer Quiz with Friends";
export const HOME_DESCRIPTION =
  "Host a live party trivia game with friends. AI builds a custom multiplayer quiz on any topic, everyone joins from iPhone or browser with one link, and you play on a shared countdown — no guest accounts required.";

export const SEO_LANDING_PATHS = [
  "/party-trivia-app",
  "/multiplayer-trivia-with-friends",
  "/ai-quiz-generator",
  "/game-night-quiz",
  "/geography-quiz",
  "/pdf-to-quiz",
  "/how-it-works",
] as const;

export type SeoLandingPath = (typeof SEO_LANDING_PATHS)[number];
