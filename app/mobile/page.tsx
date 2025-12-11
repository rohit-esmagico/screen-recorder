'use client';

import dynamic from 'next/dynamic';

const MobileRecorder = dynamic(() => import('../components/MobileRecorder'), {
  ssr: false,
});

export default function MobilePage() {
  return (
    <main className="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 py-8">
      <MobileRecorder />
    </main>
  );
}
