import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Support — WhoSmarter',
  description: 'Contact WhoSmarter support for account, billing, or technical help.',
};

export default function SupportLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
