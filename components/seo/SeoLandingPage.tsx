import Link from "next/link";
import HomeDotTexture from "@/components/HomeDotTexture";
import JsonLd from "@/components/seo/JsonLd";
import { faqPageJsonLd } from "@/lib/seo/jsonld";
import {
  LANDING_NAV_LINKS,
  type SeoLandingPageContent,
} from "@/lib/seo/landing";
import { APP_STORE_URL } from "@/lib/seo/site";

export default function SeoLandingPage({
  page,
}: {
  page: SeoLandingPageContent;
}) {
  const related = LANDING_NAV_LINKS.filter((link) => link.href !== page.path);

  return (
    <main className="relative min-h-dvh px-4 py-8 sm:px-6 sm:py-12">
      <HomeDotTexture />
      <JsonLd data={faqPageJsonLd(page.faqs)} />
      <div className="relative z-10 mx-auto flex w-full max-w-2xl flex-col gap-8">
        <div className="flex items-center justify-between gap-3">
          <Link
            href="/"
            className="text-sm text-[var(--text-muted)] underline hover:text-[var(--text-secondary)]"
          >
            Back to home
          </Link>
          <Link
            href="/"
            className="text-sm font-semibold text-[var(--text-primary)]"
          >
            WhoSmarter
          </Link>
        </div>

        <header className="flex flex-col gap-3">
          <h1 className="text-3xl font-bold tracking-tight text-[var(--text-primary)] sm:text-4xl">
            {page.h1}
          </h1>
          {page.intro.map((paragraph) => (
            <p
              key={paragraph}
              className="text-sm leading-relaxed text-[var(--text-secondary)] sm:text-base"
            >
              {paragraph}
            </p>
          ))}
        </header>

        <div className="flex flex-col gap-3 sm:flex-row">
          <Link
            href="/"
            className="keycap keycap-primary inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-semibold"
          >
            Play on WhoSmarter
          </Link>
          <a
            href={APP_STORE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="keycap keycap-secondary inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-semibold"
          >
            Download the iOS app
          </a>
        </div>

        {page.sections.map((section) => (
          <section key={section.heading} className="flex flex-col gap-3">
            <h2 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">
              {section.heading}
            </h2>
            {section.paragraphs.map((paragraph) => (
              <p
                key={paragraph}
                className="text-sm leading-relaxed text-[var(--text-secondary)]"
              >
                {paragraph}
              </p>
            ))}
            {section.bullets && (
              <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-[var(--text-secondary)]">
                {section.bullets.map((bullet) => (
                  <li key={bullet}>{bullet}</li>
                ))}
              </ul>
            )}
          </section>
        ))}

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">
            Frequently asked questions
          </h2>
          <div className="flex flex-col gap-3">
            {page.faqs.map((faq) => (
              <article key={faq.question} className="card p-4">
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  {faq.question}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
                  {faq.answer}
                </p>
              </article>
            ))}
          </div>
        </section>

        <section className="card flex flex-col gap-3 p-5">
          <h2 className="text-xl font-semibold tracking-tight text-[var(--text-primary)]">
            Start a live quiz
          </h2>
          <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
            Create a game on the web, or get WhoSmarter - Party Trivia on the
            App Store. Guests can join from iPhone or browser with one link.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Link
              href="/"
              className="keycap keycap-primary inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-semibold"
            >
              Play on whosmarter.com
            </Link>
            <a
              href={APP_STORE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="keycap keycap-secondary inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-semibold"
            >
              Download the iOS app
            </a>
          </div>
        </section>

        <nav aria-label="Related WhoSmarter pages" className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">
            More from WhoSmarter
          </h2>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            {related.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="text-[var(--accent)] underline underline-offset-2 hover:text-[var(--accent-hover)]"
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </main>
  );
}
