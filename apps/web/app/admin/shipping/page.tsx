'use client';

import React from 'react';
import { ShippingSettings } from '../settings/_components/ShippingSettings';

export default function AdminShippingPage() {
  return (
    <div className="space-y-6 max-w-6xl mx-auto animate-in fade-in duration-300">
      <ShippingSettings />
    </div>
  );
}
