import type { SeoLandingPath } from "@/lib/seo/site";

export interface SeoFaq {
  question: string;
  answer: string;
}

export interface SeoSection {
  heading: string;
  paragraphs: string[];
  bullets?: string[];
}

export interface SeoLandingPageContent {
  path: SeoLandingPath;
  title: string;
  description: string;
  h1: string;
  intro: string[];
  sections: SeoSection[];
  faqs: SeoFaq[];
}

export const landingPages: Record<SeoLandingPath, SeoLandingPageContent> = {
  "/party-trivia-app": {
    path: "/party-trivia-app",
    title: "Party Trivia App for Friends — WhoSmarter",
    description:
      "WhoSmarter is a party trivia app for iPhone and the browser. Generate a live quiz on any topic, share one link, and play with friends on a shared countdown.",
    h1: "Party trivia app for friends",
    intro: [
      "WhoSmarter turns a living room, group chat, or video call into a live trivia game. Pick a topic, let AI write the questions, and play together without printing cards or building a slide deck.",
      "Guests join from an iPhone or any browser with one link. Nobody except the host needs an account, so a party round can start as soon as people sit down.",
    ],
    sections: [
      {
        heading: "A trivia game built for parties",
        paragraphs: [
          "Party trivia works when everyone hears the same question at the same time. WhoSmarter uses a shared countdown, live scores, and a winner screen so the room stays in sync.",
        ],
        bullets: [
          "Up to 6 players: the host plus 5 friends",
          "Multiple choice for fast tapping, or open answers typed out",
          "Scoring where every correct answer counts, or only the first correct answer",
          "Optional live video grid so you can see reactions",
          "Room QR codes for people sitting next to you",
        ],
      },
      {
        heading: "Any topic, including inside jokes",
        paragraphs: [
          "Type a prompt such as 90s movies, world capitals, or a friend’s birthday lore. WhoSmarter generates a custom quiz in seconds. You can also run a geography round or upload a PDF when the questions should come from a document.",
        ],
      },
      {
        heading: "Play on iPhone or the web",
        paragraphs: [
          "Download WhoSmarter - Party Trivia on the App Store, or host and join at whosmarter.com. The same invite link works across iPhone and browser, which helps when some friends have the app and others do not.",
        ],
      },
    ],
    faqs: [
      {
        question: "Is WhoSmarter a party trivia app?",
        answer:
          "Yes. WhoSmarter is a live party trivia app for iPhone and the web. The host creates a quiz, shares a link or QR code, and friends play together on a shared countdown.",
      },
      {
        question: "Do party guests need to download the app?",
        answer:
          "No. Guests can join from a browser with the invite link. The iPhone app is optional and uses the same rooms.",
      },
      {
        question: "Can we play trivia on any topic?",
        answer:
          "Yes. The host types a topic and AI generates the questions. Geography quizzes and PDF-based quizzes are also available.",
      },
    ],
  },

  "/multiplayer-trivia-with-friends": {
    path: "/multiplayer-trivia-with-friends",
    title: "Multiplayer Trivia with Friends Online — WhoSmarter",
    description:
      "Play multiplayer trivia with friends online. WhoSmarter hosts a live quiz for up to 6 players who join from iPhone or browser with one link and no guest accounts.",
    h1: "Multiplayer trivia with friends",
    intro: [
      "WhoSmarter is an online quiz with friends that feels like a TV game show. Everyone joins the same room, sees the same question, and answers before the shared timer ends.",
      "The host creates the game. Friends join free from a phone or computer. There is no lobby code to memorize beyond the invite link or QR code.",
    ],
    sections: [
      {
        heading: "Live multiplayer, not pass-the-phone trivia",
        paragraphs: [
          "Each player uses their own device. That keeps answers private until the reveal and lets people join from different rooms or cities.",
        ],
        bullets: [
          "Real-time rooms for 2 to 6 players",
          "Shared question clock for every round",
          "Live scoreboard after each question",
          "Optional cameras and microphones",
          "Invite-only rooms, or list a public game for others to join",
        ],
      },
      {
        heading: "Join with one link",
        paragraphs: [
          "Send the room link in a group chat, or show the QR code in person. Guests tap in without creating an account. The host signs in with Google when creating a quiz on the web.",
        ],
      },
      {
        heading: "Choose how answers work",
        paragraphs: [
          "Multiple choice is the fastest party format. Open answer lets players type the response. Hosts can also set answer time, question count from 3 to 20, and difficulty for topic quizzes.",
        ],
      },
    ],
    faqs: [
      {
        question: "How do I play multiplayer trivia with friends online?",
        answer:
          "Create a WhoSmarter quiz, share the invite link or QR code, and have friends join from iPhone or a browser. Everyone answers on the same countdown.",
      },
      {
        question: "Is joining a WhoSmarter quiz free?",
        answer:
          "Yes. Joining a quiz is always free. The host uses a free trial to create quizzes, with optional subscriptions for more hosting.",
      },
      {
        question: "Can friends play from different devices?",
        answer:
          "Yes. Players can mix iPhone and browser in the same room.",
      },
    ],
  },

  "/ai-quiz-generator": {
    path: "/ai-quiz-generator",
    title: "AI Quiz Generator & Custom Quiz Maker — WhoSmarter",
    description:
      "Generate a custom multiplayer quiz on any topic with WhoSmarter. AI writes the questions, then friends join a live game from iPhone or the browser.",
    h1: "AI quiz generator for custom multiplayer quizzes",
    intro: [
      "WhoSmarter is a custom quiz maker for live play. Type any topic — history, a TV show, science, or a private joke — and AI generates the questions for a multiplayer room.",
      "You are not exporting a worksheet. The quiz opens as a live game with a lobby, invite link, shared timer, and scores.",
    ],
    sections: [
      {
        heading: "Make a quiz on any topic",
        paragraphs: [
          "The host chooses the topic, difficulty, and number of questions. WhoSmarter writes the round, then opens the room so friends can join immediately.",
        ],
        bullets: [
          "Free-text topics in the language of the quiz",
          "Easy, medium, or hard difficulty for topic quizzes",
          "3 to 20 questions per game",
          "Multiple choice or open-answer formats",
          "UI languages including English, Spanish, French, German, Japanese, Russian, and Arabic",
        ],
      },
      {
        heading: "More than a topic box",
        paragraphs: [
          "When a free-text topic is not the right source, switch to a geography quiz or upload a PDF. PDF quizzes are generated from the document text, with topic and difficulty turned off.",
        ],
      },
      {
        heading: "From generated questions to a live game",
        paragraphs: [
          "After generation, share the link. Guests join with no account. Everyone plays the same AI-written questions on a shared countdown, then rematch if you want another round.",
        ],
      },
    ],
    faqs: [
      {
        question: "Can WhoSmarter generate a quiz on any topic?",
        answer:
          "Yes. The host types a topic and WhoSmarter generates a custom quiz for a live multiplayer game.",
      },
      {
        question: "Is this an AI quiz generator for parties?",
        answer:
          "Yes. The generated quiz is meant to be played together in real time, with friends joining from iPhone or the browser.",
      },
      {
        question: "Can I make a quiz from a PDF instead of a topic?",
        answer:
          "Yes. Upload a PDF and WhoSmarter builds questions from the document text. Long files use the first 30 pages.",
      },
    ],
  },

  "/game-night-quiz": {
    path: "/game-night-quiz",
    title: "Game Night Quiz for Family and Friends — WhoSmarter",
    description:
      "Host a game night quiz with family and friends. WhoSmarter creates a live trivia round on any topic, with one invite link and play on iPhone or browser.",
    h1: "Game night quiz for family and friends",
    intro: [
      "A game night quiz should start quickly and keep everyone in the same round. WhoSmarter gives the host a custom quiz, then lets family and friends join from the couch or another house.",
      "Use it for a weekly quiz night, a holiday gathering, or a remote hangout. Optional cameras make remote play feel closer to sitting in the same room.",
    ],
    sections: [
      {
        heading: "Quiz night without prep work",
        paragraphs: [
          "Skip writing questions by hand. Choose a topic everyone cares about, or mix in geography when the group wants maps, capitals, and flags.",
        ],
        bullets: [
          "Host creates the quiz in a few taps",
          "Share a link or show a QR code",
          "Guests join with no account",
          "Play 3 to 20 questions on a shared timer",
          "See scores and a winner at the end",
        ],
      },
      {
        heading: "Works in one room or across devices",
        paragraphs: [
          "People in the same room can scan the QR code. People joining remotely can open the same link on iPhone or in a browser. Invite-only is on by default so the room stays private.",
        ],
      },
      {
        heading: "Keep the night moving",
        paragraphs: [
          "Multiple choice keeps answers fast. Open answer is better when you want people to type the response. Hosts can turn cameras off if the group prefers a quieter quiz.",
        ],
      },
    ],
    faqs: [
      {
        question: "What is a good game night quiz app for family?",
        answer:
          "WhoSmarter works for family and friends because the host can pick any topic, guests join with one link, and everyone plays the same live round.",
      },
      {
        question: "Can some players join from home while others are together?",
        answer:
          "Yes. WhoSmarter rooms work across iPhone and browser, so mixed in-person and remote groups can play together.",
      },
      {
        question: "Do we need to prepare questions before game night?",
        answer:
          "No. Type a topic, upload a PDF, or start a geography quiz, and WhoSmarter generates the questions.",
      },
    ],
  },

  "/geography-quiz": {
    path: "/geography-quiz",
    title: "Geography Quiz Game & World Capitals Trivia — WhoSmarter",
    description:
      "Play a live geography quiz with friends. WhoSmarter includes world capitals trivia, maps, flags, and currencies for multiplayer rounds on iPhone or browser.",
    h1: "Geography quiz game and world capitals trivia",
    intro: [
      "WhoSmarter includes a dedicated geography quiz, separate from free-text topics. Hosts pick question types and regions, then friends play a live multiplayer round.",
      "Use it for world capitals trivia, flag drills, currency questions, or a map challenge where players name the highlighted country.",
    ],
    sections: [
      {
        heading: "Geography question types",
        paragraphs: [
          "Open More on the create form, choose Geography, and select the kinds of questions you want. Geography cannot be combined with a PDF quiz in the same game.",
        ],
        bullets: [
          "Map — name the highlighted country",
          "Capitals — what is the capital of a country, or which country a capital belongs to",
          "Flags — identify a flag or the country it belongs to",
          "Currencies",
          "Eliminate — clear every country in the selected region",
        ],
      },
      {
        heading: "Play the world or one region",
        paragraphs: [
          "Leave regions empty to play worldwide, or limit the quiz to Europe, Asia, Africa, North America, South America, or Oceania. That makes a shorter family round or a harder world-capitals night.",
        ],
      },
      {
        heading: "Same live multiplayer as every WhoSmarter quiz",
        paragraphs: [
          "Geography games still use the lobby, invite link or QR code, shared countdown, and scores. Guests join from iPhone or the browser with no account.",
        ],
      },
    ],
    faqs: [
      {
        question: "Does WhoSmarter have a world capitals quiz?",
        answer:
          "Yes. Geography mode includes capital questions in both directions: naming a country’s capital, and naming the country for a given capital.",
      },
      {
        question: "Can we play a geography quiz with friends online?",
        answer:
          "Yes. The host starts a geography room and friends join with the invite link or QR code for a live multiplayer game.",
      },
      {
        question: "Can I mix geography with a PDF quiz?",
        answer:
          "No. Geography and PDF quizzes are mutually exclusive. Choosing one clears the other.",
      },
    ],
  },

  "/pdf-to-quiz": {
    path: "/pdf-to-quiz",
    title: "PDF to Quiz — Turn a Document into a Live Game — WhoSmarter",
    description:
      "Upload a PDF and WhoSmarter builds a live multiplayer quiz from the document text. Friends join from iPhone or browser with one link — no guest accounts.",
    h1: "Turn a PDF into a live multiplayer quiz",
    intro: [
      "WhoSmarter can build a quiz from a PDF you upload. The host picks a document instead of typing a topic, and questions are generated from that document’s text.",
      "This is useful for class notes, a club reading, onboarding material, or any handout the group should actually remember.",
    ],
    sections: [
      {
        heading: "How PDF quizzes work",
        paragraphs: [
          "On the create form, open More, choose PDF, and pick or drop a file. While a PDF is selected, the topic and difficulty controls turn off because the document is the source.",
        ],
        bullets: [
          "PDF files up to 20 MB",
          "The first 30 pages are used when a file is longer",
          "Extracted text is capped so generation stays reliable",
          "Image-only scans without extractable text cannot be used",
          "Guests do not need the PDF — they only play the generated questions",
        ],
      },
      {
        heading: "Same live game after the upload",
        paragraphs: [
          "Once the quiz is created, the room works like any other WhoSmarter game: invite link or QR code, up to 6 players, shared countdown, and multiple choice or open answers.",
        ],
      },
      {
        heading: "Available on web and iPhone",
        paragraphs: [
          "PDF-sourced quizzes are supported on whosmarter.com and in the WhoSmarter iPhone app. Rematch can generate a fresh question set from the same document when the host’s create quota allows.",
        ],
      },
    ],
    faqs: [
      {
        question: "Can WhoSmarter make a quiz from a PDF?",
        answer:
          "Yes. Upload a PDF on the create form and WhoSmarter generates questions from the document text for a live multiplayer game.",
      },
      {
        question: "Do players need the PDF file to join?",
        answer:
          "No. Only the host uploads the PDF. Guests join with the invite link and play the generated questions.",
      },
      {
        question: "What happens with a long PDF?",
        answer:
          "WhoSmarter uses the first 30 pages and shows a note when the file is truncated. Image-only PDFs without extractable text are rejected.",
      },
    ],
  },

  "/how-it-works": {
    path: "/how-it-works",
    title: "How WhoSmarter Works — Host, Share, Play — WhoSmarter",
    description:
      "See how WhoSmarter works: the host creates a quiz, shares a link or QR code, and friends play on iPhone or browser with no account required.",
    h1: "How WhoSmarter works",
    intro: [
      "WhoSmarter is a live quiz for up to 6 players. The host sets up the game, friends join with one link, and everyone answers on a shared countdown.",
      "Guests do not create accounts. The host signs in when creating a quiz on the web.",
    ],
    sections: [
      {
        heading: "1. Host a quiz",
        paragraphs: [
          "On whosmarter.com or the iPhone app, the host picks a topic, a geography setup, or a PDF. Optional settings include question count, answer time, multiple choice or open answer, cameras, and invite-only.",
        ],
      },
      {
        heading: "2. Share a link or QR code",
        paragraphs: [
          "The lobby shows an invite link and a room QR code. Send the link to a group chat, or let people scan the code in the same room. Up to 5 friends can join the host.",
        ],
      },
      {
        heading: "3. Play on iPhone or in the browser",
        paragraphs: [
          "Players open the link on iPhone or any modern browser. Everyone sees the same question and timer. After the last round, WhoSmarter shows the winner.",
        ],
        bullets: [
          "No guest accounts",
          "Multiple choice or open answers",
          "Optional live video grid",
          "Arabic RTL support",
          "Join is free",
        ],
      },
    ],
    faqs: [
      {
        question: "How do I start a WhoSmarter game?",
        answer:
          "Open whosmarter.com or the iPhone app, create a quiz as the host, then share the invite link or QR code with friends.",
      },
      {
        question: "Do players need an account?",
        answer:
          "Guests do not. They join with the link or QR code. The host signs in to create a quiz on the web.",
      },
      {
        question: "Can we play if some people use iPhone and others use a computer?",
        answer:
          "Yes. WhoSmarter rooms work across the iPhone app and the browser.",
      },
    ],
  },
};

export const LANDING_NAV_LINKS = [
  { href: "/", label: "Play WhoSmarter" },
  { href: "/party-trivia-app", label: "Party trivia app" },
  { href: "/multiplayer-trivia-with-friends", label: "Multiplayer trivia" },
  { href: "/ai-quiz-generator", label: "AI quiz generator" },
  { href: "/game-night-quiz", label: "Game night quiz" },
  { href: "/geography-quiz", label: "Geography quiz" },
  { href: "/pdf-to-quiz", label: "PDF to quiz" },
  { href: "/how-it-works", label: "How it works" },
] as const;
