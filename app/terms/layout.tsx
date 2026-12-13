import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Terms of Use — WhoSmarter',
  description: 'Terms governing access to and use of the WhoSmarter web application.',
};

export default function TermsLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
