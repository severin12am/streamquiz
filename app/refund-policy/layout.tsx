import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Refund Policy — WhoSmarter',
  description: 'Refund and cancellation policy for WhoSmarter paid subscriptions.',
};

export default function RefundPolicyLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
