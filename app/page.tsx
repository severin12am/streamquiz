import type { Metadata } from "next";
import HomePageClient from "@/components/HomePageClient";
import JsonLd from "@/components/seo/JsonLd";
import { HOME_FAQS } from "@/components/HomeSeoContent";
import { faqPageJsonLd, softwareApplicationJsonLd } from "@/lib/seo/jsonld";
import { homeMetadata } from "@/lib/seo/metadata";

export const metadata: Metadata = homeMetadata;

export default function HomePage() {
  return (
    <>
      <JsonLd data={softwareApplicationJsonLd()} />
      <JsonLd data={faqPageJsonLd(HOME_FAQS)} />
      <HomePageClient />
    </>
  );
}
