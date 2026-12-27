import Link from "next/link";
import { APP_STORE_URL } from "@/lib/seo/site";

const HOW_IT_WORKS = [
  {
    title: "Create a quiz",
    body: "Type any topic, drop in a PDF, or start a geography round. WhoSmarter generates the questions and opens a live room.",
  },
  {
    title: "Share a link or QR code",
    body: "Send one invite. Up to 5 friends join from an iPhone or any browser. Guests do not need an account.",
  },
  {
    title: "Play on a shared countdown",
    body: "Everyone answers together with multiple choice or open answers. Scores update live, then you see who wins.",
  },
] as const;

export const HOME_FAQS = [
  {
    question: "What is WhoSmarter?",
    answer:
      "WhoSmarter is a live party trivia game and multiplayer quiz for friends. The host picks a topic, AI writes the questions, and everyone plays together on a shared countdown from iPhone or the browser.",
  },
  {
    question: "Do guests need an account to join?",
    answer:
      "No. Guests join with the invite link or by scanning the room QR code. Only the host signs in to create a quiz.",
  },
  {
    question: "How many people can play?",
    answer:
      "A room holds up to 6 players: the host plus up to 5 friends. Each person plays from their own phone or computer.",
  },
  {
    question: "Can we play on iPhone and in the browser?",
    answer:
      "Yes. Hosts and guests can use the WhoSmarter iPhone app or whosmarter.com. One link works across both.",
  },
  {
    question: "Does WhoSmarter support custom topics and PDFs?",
    answer:
      "Yes. You can generate a quiz on any topic, run a geography game with maps and capitals, or upload a PDF so questions come from that document.",
  },
] as const;

const EXPLORE_LINKS = [
  { href: "/party-trivia-app", label: "Party trivia app" },
  { href: "/multiplayer-trivia-with-friends", label: "Multiplayer trivia with friends" },
  { href: "/ai-quiz-generator", label: "AI quiz generator" },
  { href: "/game-night-quiz", label: "Game night quiz" },
  { href: "/geography-quiz", label: "Geography quiz" },
  { href: "/pdf-to-quiz", label: "PDF to quiz" },
  { href: "/how-it-works", label: "How it works" },
] as const;

export default function HomeSeoContent() {
  return (
    <div className="relative z-10 w-full border-t border-[var(--border)] bg-[var(--bg-base)] px-4 py-12 sm:px-6 sm:py-16">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-12">
        <section className="flex flex-col gap-4">
          <h2 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            How WhoSmarter works
          </h2>
          <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
            WhoSmarter is a party trivia game for friends. Start a custom quiz
            above, invite people with one link, and play a live multiplayer
            round without making guests create accounts.
          </p>
          <ol className="grid gap-3 sm:grid-cols-3">
            {HOW_IT_WORKS.map((step, index) => (
              <li key={step.title} className="card p-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--accent)]">
                  Step {index + 1}
                </p>
                <h3 className="mt-2 text-base font-semibold text-[var(--text-primary)]">
                  {step.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
                  {step.body}
                </p>
              </li>
            ))}
          </ol>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Built for live quiz nights
          </h2>
          <ul className="grid gap-2 text-sm leading-relaxed text-[var(--text-secondary)] sm:grid-cols-2">
            <li>AI quizzes on any topic you can name</li>
            <li>Multiple choice or open-answer rounds</li>
            <li>Optional live video grid and mute</li>
            <li>Invite-only rooms or public open games</li>
            <li>Geography maps, capitals, flags, and currencies</li>
            <li>PDF quizzes grounded in your document</li>
            <li>Arabic right-to-left display</li>
            <li>Shared timers, scores, and a winner screen</li>
          </ul>
        </section>

        <section className="flex flex-col gap-4">
          <h2 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Frequently asked questions
          </h2>
          <div className="flex flex-col gap-3">
            {HOME_FAQS.map((faq) => (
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

        <section className="flex flex-col gap-4">
          <h2 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
            Play WhoSmarter
          </h2>
          <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
            Create a quiz on the web, or download the iPhone app for party
            trivia on the go. Joining a game is free.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Link
              href="/"
              className="keycap keycap-primary inline-flex items-center justify-center rounded-xl px-5 py-3 text-sm font-semibold"
            >
              Start a quiz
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

        <nav aria-label="WhoSmarter guides" className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">
            Explore WhoSmarter
          </h2>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            {EXPLORE_LINKS.map((link) => (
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
    </div>
  );
}
