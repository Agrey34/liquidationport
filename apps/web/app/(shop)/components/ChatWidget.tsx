'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { MessageSquare, X, Send, UserCheck, Mail } from 'lucide-react';
import { apiFetch } from '../../../lib/api';
import { createClient } from '../../../lib/supabase/client';
import { isAdminUser } from '../../../lib/auth/admin-check';

type ChatSender = 'bot' | 'user' | 'admin';

interface ChatMessage {
  id: string;
  sender: ChatSender;
  senderName?: string;
  text: string;
  createdAt: string;
  clientMessageId?: string;
  optimistic?: boolean;
}

interface CustomerChatSession {
  threadId: string;
  unchanged?: boolean;
  customerName: string;
  customerEmail: string | null;
  status: 'open' | 'resolved';
  unreadByCustomer: number;
  updatedAt: string;
  clearedAt: string | null;
  messages: ChatMessage[];
}

const SESSION_ID_STORAGE_KEY = 'lp_chat_session_id_v1';
const CHAT_CACHE_STORAGE_KEY = 'lp_chat_cached_state_v1';
const CHAT_HAS_CONVERSATION_KEY = 'lp_chat_has_conversation_v1';

const DEFAULT_WELCOME_MESSAGE: ChatMessage = {
  id: 'welcome-msg',
  sender: 'bot',
  senderName: 'Liquidation Port Support',
  text: 'Hi there! How can we help you with your liquidation sourcing today?',
  createdAt: new Date().toISOString(),
};

function readExistingSessionId(): string {
  if (typeof window === 'undefined') return '';
  try {
    const existing = window.localStorage.getItem(SESSION_ID_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
      return existing;
    }
  } catch {
    // Ignore storage read errors
  }
  return '';
}

function getOrCreateSessionId(): string {
  if (typeof window === 'undefined') return '';
  const existing = readExistingSessionId();
  if (existing) return existing;
  try {
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '')
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    window.localStorage.setItem(SESSION_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `${Date.now().toString(36)}guest`;
  }
}

function formatMessageTime(iso: string): string {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export default function ChatWidget() {
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([DEFAULT_WELCOME_MESSAGE]);
  const [inputValue, setInputValue] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [showContactForm, setShowContactForm] = useState(false);
  const [contactSaved, setContactSaved] = useState(false);

  const sessionIdRef = useRef<string>('');
  const updatedAtRef = useRef<string>('');
  const clearedAtRef = useRef<string | null>(null);
  const didInitialSyncRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const persistLocalCache = useCallback(
    (nextMessages: ChatMessage[], updatedAt: string, clearedAt: string | null, name?: string, email?: string | null) => {
      if (typeof window === 'undefined') return;
      try {
        window.localStorage.setItem(
          CHAT_CACHE_STORAGE_KEY,
          JSON.stringify({
            messages: nextMessages,
            updatedAt,
            clearedAt,
            customerName: name || '',
            customerEmail: email || '',
          }),
        );
      } catch {
        // Ignore storage quota errors
      }
    },
    [],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior, block: 'end' });
    }
  }, []);

  // 1. Instant 0ms hydration from localStorage on mount (do not mint a session ID until needed)
  useEffect(() => {
    const existingSid = readExistingSessionId();
    if (existingSid) {
      sessionIdRef.current = existingSid;
    }

    if (typeof window !== 'undefined') {
      try {
        const cachedRaw = window.localStorage.getItem(CHAT_CACHE_STORAGE_KEY);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw) as {
            messages?: ChatMessage[];
            updatedAt?: string;
            clearedAt?: string | null;
            customerName?: string;
            customerEmail?: string;
          };
          if (Array.isArray(cached.messages) && cached.messages.length > 0) {
            setMessages(cached.messages);
          }
          if (typeof cached.updatedAt === 'string') {
            updatedAtRef.current = cached.updatedAt;
          }
          if (typeof cached.clearedAt === 'string') {
            clearedAtRef.current = cached.clearedAt;
          }
          if (typeof cached.customerName === 'string' && cached.customerName) {
            setCustomerName(cached.customerName);
          }
          if (typeof cached.customerEmail === 'string' && cached.customerEmail) {
            setCustomerEmail(cached.customerEmail);
            setContactSaved(true);
          }
        }
      } catch {
        // Ignore malformed local cache
      }
    }
  }, []);

  // 2. Sync with backend session (supports lightweight delta polling via `since`)
  const syncSession = useCallback(
    async (options?: { forceFull?: boolean; markRead?: boolean }) => {
      const sid = sessionIdRef.current || getOrCreateSessionId();
      sessionIdRef.current = sid;

      const params = new URLSearchParams({ sessionId: sid });
      if (!options?.forceFull && updatedAtRef.current) {
        params.set('since', updatedAtRef.current);
      }
      if (options?.markRead || isOpen) {
        params.set('markRead', 'true');
      }

      try {
        const res = await apiFetch<CustomerChatSession>(`/chat/session?${params.toString()}`, {
          method: 'GET',
          authScope: 'buyer',
          silent: true,
        });
        const data = res.data;
        if (!data) return;

        if (data.unchanged) {
          if (!isOpen && typeof data.unreadByCustomer === 'number') {
            setUnreadCount(data.unreadByCustomer);
          }
          return;
        }

        if (Array.isArray(data.messages) && data.messages.length > 0) {
          setMessages(data.messages);
          updatedAtRef.current = data.updatedAt || new Date().toISOString();
          clearedAtRef.current = data.clearedAt || null;
          persistLocalCache(
            data.messages,
            updatedAtRef.current,
            clearedAtRef.current,
            data.customerName,
            data.customerEmail,
          );
        }

        if (data.customerEmail) {
          setCustomerEmail(data.customerEmail);
          setContactSaved(true);
        }
        if (data.customerName && !data.customerName.startsWith('Visitor #')) {
          setCustomerName(data.customerName);
        }

    if (data.messages && data.messages.some((m) => m.sender === 'user' || m.sender === 'admin')) {
          try {
            window.localStorage.setItem(CHAT_HAS_CONVERSATION_KEY, '1');
          } catch {
            // Ignore storage errors
          }
        }

        if (isOpen || options?.markRead) {
          setUnreadCount(0);
        } else if (typeof data.unreadByCustomer === 'number') {
          setUnreadCount(data.unreadByCustomer);
        }
      } catch {
        // Keep optimistic local state if offline or server unreachable
      }
    },
    [isOpen, persistLocalCache],
  );

  // Initial sync on mount only if visitor already has a chat conversation or an active buyer session
  useEffect(() => {
    if (didInitialSyncRef.current) return;
    didInitialSyncRef.current = true;

    void (async () => {
      let hasPriorConversation = false;
      try {
        if (window.localStorage.getItem(CHAT_HAS_CONVERSATION_KEY) === '1') {
          hasPriorConversation = true;
        } else {
          const cachedRaw = window.localStorage.getItem(CHAT_CACHE_STORAGE_KEY);
          if (cachedRaw) {
            const cached = JSON.parse(cachedRaw) as { messages?: ChatMessage[] };
            hasPriorConversation =
              Array.isArray(cached.messages) &&
              cached.messages.some((m) => m.sender === 'user' || m.sender === 'admin');
          }
        }
      } catch {
        hasPriorConversation = false;
      }

      if (hasPriorConversation) {
        await syncSession({ forceFull: true });
        return;
      }

      // Check local Supabase buyer session (no network call) so signed-in buyers see unread admin replies
      try {
        const session = (await createClient().auth.getSession()).data.session;
        if (session?.user && !isAdminUser(session.user)) {
          await syncSession({ forceFull: true });
        }
      } catch {
        // Anonymous visitor without chat history — skip initial /chat/session request
      }
    })();
  }, [syncSession]);

  // Visibility-aware fast polling
  useEffect(() => {
    const hasConversation = messages.some((m) => m.sender === 'user' || m.sender === 'admin');
    if (!isOpen && !hasConversation) {
      return;
    }

    const intervalMs = isOpen ? 3000 : 10000;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void syncSession({ markRead: isOpen });
    }, intervalMs);

    return () => clearInterval(timer);
  }, [isOpen, messages, syncSession]);

  // Auto-scroll when opened or when message count changes
  useEffect(() => {
    if (isOpen) {
      const id = setTimeout(() => {
        scrollToBottom('smooth');
        inputRef.current?.focus();
      }, 60);
      return () => clearTimeout(id);
    }
  }, [isOpen, messages.length, scrollToBottom]);

  const handleToggleOpen = () => {
    const nextOpen = !isOpen;
    setIsOpen(nextOpen);
    if (nextOpen) {
      setUnreadCount(0);
      void syncSession({ forceFull: true, markRead: true });
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputValue.trim();
    if (!trimmed || isSending) return;

    const sid = sessionIdRef.current || getOrCreateSessionId();
    sessionIdRef.current = sid;

    const clientMessageId = `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const nowIso = new Date().toISOString();

    const optimisticMsg: ChatMessage = {
      id: clientMessageId,
      sender: 'user',
      senderName: customerName || 'You',
      text: trimmed,
      createdAt: nowIso,
      clientMessageId,
      optimistic: true,
    };

    const optimisticList = [...messages, optimisticMsg];
    setMessages(optimisticList);
    setInputValue('');
    setIsSending(true);
    try {
      window.localStorage.setItem(CHAT_HAS_CONVERSATION_KEY, '1');
    } catch {
      // Ignore storage errors
    }
    persistLocalCache(optimisticList, nowIso, clearedAtRef.current, customerName, customerEmail);

    try {
      const res = await apiFetch<CustomerChatSession>(`/chat/messages?sessionId=${encodeURIComponent(sid)}`, {
        method: 'POST',
        authScope: 'buyer',
        silent: true,
        body: JSON.stringify({
          text: trimmed,
          sessionId: sid,
          clientMessageId,
          ...(customerName.trim() ? { customerName: customerName.trim() } : {}),
          ...(customerEmail.trim() ? { customerEmail: customerEmail.trim() } : {}),
        }),
      });

      const data = res.data;
      if (data && Array.isArray(data.messages) && data.messages.length > 0) {
        setMessages(data.messages);
        updatedAtRef.current = data.updatedAt;
        clearedAtRef.current = data.clearedAt;
        persistLocalCache(
          data.messages,
          data.updatedAt,
          data.clearedAt,
          data.customerName,
          data.customerEmail,
        );
      }
    } catch {
      // Mark optimistic message as saved locally even if network temporarily hiccups
      setMessages((prev) =>
        prev.map((m) => (m.id === clientMessageId ? { ...m, optimistic: false } : m)),
      );
    } finally {
      setIsSending(false);
    }
  };

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerEmail.trim() && !customerName.trim()) return;
    const sid = sessionIdRef.current || getOrCreateSessionId();

    try {
      const res = await apiFetch<CustomerChatSession>(`/chat/profile?sessionId=${encodeURIComponent(sid)}`, {
        method: 'PATCH',
        authScope: 'buyer',
        silent: true,
        body: JSON.stringify({
          sessionId: sid,
          ...(customerName.trim() ? { customerName: customerName.trim() } : {}),
          ...(customerEmail.trim() ? { customerEmail: customerEmail.trim() } : {}),
        }),
      });
      if (res.data) {
        setContactSaved(true);
        setShowContactForm(false);
        persistLocalCache(
          res.data.messages || messages,
          res.data.updatedAt || updatedAtRef.current,
          res.data.clearedAt || clearedAtRef.current,
          res.data.customerName,
          res.data.customerEmail,
        );
      }
    } catch {
      setContactSaved(true);
      setShowContactForm(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleToggleOpen}
        aria-label={isOpen ? 'Close support chat' : 'Open support chat'}
        className="fixed bottom-24 sm:bottom-6 right-6 h-14 w-14 bg-primary text-white rounded-full flex items-center justify-center shadow-2xl hover:bg-accent transition-all z-50 transform hover:scale-105 active:scale-95"
      >
        {isOpen ? (
          <X className="h-6 w-6" />
        ) : (
          <MessageSquare className="h-6 w-6" fill="currentColor" />
        )}
        {!isOpen && unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1.5 bg-red-500 text-white text-xs font-bold rounded-full flex items-center justify-center shadow-md border-2 border-white">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="fixed bottom-40 sm:bottom-24 right-6 w-80 sm:w-96 bg-white border border-neutral-200 rounded-2xl shadow-2xl z-50 overflow-hidden flex flex-col animate-in slide-in-from-bottom-5 fade-in duration-200">
          {/* Header */}
          <div className="bg-primary text-white p-4 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <span className="relative flex h-2.5 w-2.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-400" />
              </span>
              <div>
                <h3 className="font-bold text-sm leading-tight">Liquidation Port Support</h3>
                <p className="text-xs text-white/80">We typically reply in a few minutes.</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowContactForm((prev) => !prev)}
              title={contactSaved ? `Connected as ${customerEmail || customerName}` : 'Add contact details'}
              className="text-xs px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white flex items-center gap-1 transition-colors"
            >
              {contactSaved ? (
                <>
                  <UserCheck className="w-3.5 h-3.5 text-emerald-300" />
                  <span className="truncate max-w-24">{customerName || customerEmail}</span>
                </>
              ) : (
                <>
                  <Mail className="w-3.5 h-3.5" />
                  <span>Contact Info</span>
                </>
              )}
            </button>
          </div>

          {/* Optional Contact Info Drawer */}
          {showContactForm && (
            <form
              onSubmit={handleSaveContact}
              className="bg-neutral-100 border-b border-neutral-200 px-3.5 py-2.5 flex flex-col gap-2"
            >
              <p className="text-xs text-neutral-600 font-medium">
                Leave your name and email so our desk can follow up on your inquiry:
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Your name"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  className="w-1/2 bg-white border border-neutral-200 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-primary"
                />
                <input
                  type="email"
                  placeholder="Email address"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  className="w-1/2 bg-white border border-neutral-200 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowContactForm(false)}
                  className="text-xs text-neutral-500 hover:text-neutral-700 px-2 py-1"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="text-xs bg-primary text-white font-semibold px-3 py-1 rounded-lg hover:bg-accent transition-colors"
                >
                  Save
                </button>
              </div>
            </form>
          )}

          {/* Messages Area */}
          <div className="flex-1 p-4 h-80 overflow-y-auto bg-neutral-50 flex flex-col gap-3">
            {messages.map((msg) => {
              const isUser = msg.sender === 'user';
              const isAdmin = msg.sender === 'admin';
              const timeStr = formatMessageTime(msg.createdAt);

              return (
                <div
                  key={msg.id}
                  className={`max-w-4/5 flex flex-col ${
                    isUser ? 'self-end items-end' : 'self-start items-start'
                  }`}
                >
                  {isAdmin && (
                    <span className="text-xs font-semibold text-primary mb-0.5 px-1">
                      {msg.senderName || 'Support Desk'}
                    </span>
                  )}
                  <div
                    className={`rounded-2xl p-3 text-sm whitespace-pre-wrap break-words ${
                      isUser
                        ? 'bg-primary text-white rounded-br-sm shadow-xs'
                        : isAdmin
                          ? 'bg-indigo-50 border border-indigo-200 text-neutral-900 rounded-bl-sm shadow-xs'
                          : 'bg-white border border-neutral-200 text-neutral-800 rounded-bl-sm'
                    } ${msg.optimistic ? 'opacity-80' : 'opacity-100'}`}
                  >
                    {msg.text}
                  </div>
                  {timeStr && (
                    <span className="text-xs text-neutral-400 mt-0.5 px-1">
                      {msg.optimistic ? 'Sending...' : timeStr}
                    </span>
                  )}
                </div>
              );
            })}
            <div ref={messagesEndRef} />
          </div>

          {/* Input Area */}
          <form
            className="p-3 bg-white border-t border-neutral-200 flex gap-2"
            onSubmit={handleSend}
          >
            <input
              ref={inputRef}
              type="text"
              placeholder="Write a message..."
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              maxLength={2000}
              className="flex-1 bg-neutral-100 rounded-xl px-4 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
            />
            <button
              type="submit"
              disabled={!inputValue.trim()}
              aria-label="Send message"
              className="h-10 w-10 bg-primary text-white rounded-xl flex items-center justify-center disabled:opacity-50 hover:bg-accent transition-colors shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
