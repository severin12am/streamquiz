'use client';

import OpsGate from '@/components/ops-map/OpsGate';
import OpsMapApp from '@/components/ops-map/OpsMapApp';
import { useOpsSecret } from '@/components/ops-map/useOpsSecret';
import { buildDemoPackets } from '@/lib/ops-map/demo-packets';

const DEMO = buildDemoPackets();

export default function StudioClient() {
  const { draft, setDraft, unlocked, ready, error, unlock } = useOpsSecret();

  if (!ready && !unlocked) {
    return (
      <main style={{ minHeight: '100dvh', background: '#eef3ec', color: '#1d2b27', padding: '2rem' }}>
        Checking access…
      </main>
    );
  }
  if (!unlocked) {
    return (
      <OpsGate
        title="Studio"
        lead="A map of how WhoSmarter actually runs — flows, modules, inspectable demo packets."
        draft={draft}
        error={error}
        onDraft={setDraft}
        onUnlock={unlock}
      />
    );
  }

  return (
    <OpsMapApp
      mode="studio"
      packets={DEMO}
      banner="Scripted packets, not live users. Open Sessions to replay telemetry_events."
    />
  );
}
