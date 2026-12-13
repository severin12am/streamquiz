import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isOpsDashboardConfigured } from '@/lib/ops-dashboard-auth';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Ops',
  robots: { index: false, follow: false },
};

export default function OpsLayout({ children }: { children: React.ReactNode }) {
  // Server-side kill switch: when OPS_DASHBOARD_SECRET is unset (production default),
  // every /ops/* page returns a true 404 instead of rendering client-side architecture maps.
  if (!isOpsDashboardConfigured()) {
    notFound();
  }
  return (
    <div style={{ minHeight: '100dvh', background: '#eef3ec', color: '#1d2b27' }}>{children}</div>
  );
}
