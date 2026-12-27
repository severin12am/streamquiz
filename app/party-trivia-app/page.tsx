import type { Metadata } from "next";
import SeoLandingPage from "@/components/seo/SeoLandingPage";
import { landingPages } from "@/lib/seo/landing";
import { seoMetadata } from "@/lib/seo/metadata";

const page = landingPages["/party-trivia-app"];

export const metadata: Metadata = seoMetadata({
  title: page.title,
  description: page.description,
  path: page.path,
});

export default function PartyTriviaAppPage() {
  return <SeoLandingPage page={page} />;
}
