import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Plans & Pricing — WhoSmarter',
  description: 'Compare WhoSmarter Free, Basic, and Premium plans for quiz hosts.',
};

export default function UpgradeLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
