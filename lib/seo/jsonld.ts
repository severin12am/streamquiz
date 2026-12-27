import {
  APP_STORE_URL,
  HOME_DESCRIPTION,
  SITE_NAME,
  SITE_URL,
} from "@/lib/seo/site";

export function softwareApplicationJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SITE_NAME,
    alternateName: "WhoSmarter - Party Trivia",
    applicationCategory: "GameApplication",
    operatingSystem: "iOS, Web",
    url: SITE_URL,
    downloadUrl: APP_STORE_URL,
    installUrl: APP_STORE_URL,
    description: HOME_DESCRIPTION,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
    featureList: [
      "AI-generated quizzes on any topic",
      "Live multiplayer for up to 6 players",
      "Join from iPhone or browser with one link",
      "No account required for guests",
      "Shared countdown timer",
      "Multiple choice or open answer",
      "Optional live video grid",
      "Room QR codes",
      "Arabic RTL support",
      "PDF-to-quiz from an uploaded document",
      "Geography quiz with maps, capitals, flags, and currencies",
    ],
  };
}

export function faqPageJsonLd(
  faqs: ReadonlyArray<{ question: string; answer: string }>,
) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: faq.answer,
      },
    })),
  };
}
