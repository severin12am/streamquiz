import type { Metadata } from "next";
import SeoLandingPage from "@/components/seo/SeoLandingPage";
import { landingPages } from "@/lib/seo/landing";
import { seoMetadata } from "@/lib/seo/metadata";

const page = landingPages["/game-night-quiz"];

export const metadata: Metadata = seoMetadata({
  title: page.title,
  description: page.description,
  path: page.path,
});

export default function GameNightQuizPage() {
  return <SeoLandingPage page={page} />;
}
