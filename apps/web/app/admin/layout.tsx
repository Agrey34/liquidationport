import React, { Suspense } from 'react';
import { redirect } from 'next/navigation';
import '@flaticon/flaticon-uicons/css/all/all.css';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import { createAdminServerClient } from '../../lib/supabase/admin-server';
import { isAdminUser } from '../../lib/auth/admin-check';
import SessionTimeoutProvider from './components/SessionTimeoutProvider';
import AdminTabTracker from './components/AdminTabTracker';

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createAdminServerClient();
  const { data: { user } } = await supabase.auth.getUser();

  // Defense-in-depth: Require authenticated administrator before rendering any admin content
  if (!user) {
    redirect('/admin-login');
  }

  if (!isAdminUser(user)) {
    // Deny customer access and redirect to storefront
    redirect('/');
  }

  return (
    <SessionTimeoutProvider>
      <Suspense fallback={null}>
        <AdminTabTracker />
      </Suspense>
      <div className="flex h-screen overflow-hidden bg-zinc-500 w-full font-sans antialiased">
          <Sidebar />
          
          <div className="flex flex-col flex-1 min-w-0  overflow-hidden bg-gray-200">
              <Header user={user} />
              <main className="flex-1 overflow-y-auto w-full pb-16 md:pb-0">
                <div className="max-w-7xl mx-auto p-6 md:p-8 w-full">
                  {children}
                </div>
              </main>
          </div>
     </div>
    </SessionTimeoutProvider>
  );
}
