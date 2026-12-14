"use client";

import { createContext, useContext, useEffect, useRef, ReactNode } from "react";
import { useSession } from "@/lib/auth-client";
import { clearWizardDraftMemory } from "@/hooks/useWizardDraft";

type User = {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  role?: string | null;
};

type SessionContextType = {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
};

const SessionContext = createContext<SessionContextType>({
  user: null,
  isLoading: true,
  isAuthenticated: false,
});

export function AuthProvider({ children }: { children: ReactNode }) {
  const { data: session, isPending } = useSession();
  const userId = session?.user?.id ?? null;
  const previousUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    // Remove old persisted drafts without loading their contents into this session.
    try {
      localStorage.removeItem('dispute-wizard-draft');
      localStorage.removeItem('dispute-wizard-metadata');
    } catch {
      // Storage can be disabled by browser policy. Drafts now live in memory only.
    }
  }, []);

  // Sign-out navigates client-side, so in-memory client data (the dispute wizard draft)
  // would outlive the session. Drop it when the signed-in user goes away or changes.
  useEffect(() => {
    if (isPending) return;
    const previousUserId = previousUserIdRef.current;
    if (previousUserId !== null && previousUserId !== userId) {
      clearWizardDraftMemory();
    }
    previousUserIdRef.current = userId;
  }, [isPending, userId]);

  const value: SessionContextType = {
    user: session?.user ?? null,
    isLoading: isPending,
    isAuthenticated: !!session?.user,
  };

  return (
    <SessionContext.Provider value={value}>
      {children}
    </SessionContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(SessionContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
