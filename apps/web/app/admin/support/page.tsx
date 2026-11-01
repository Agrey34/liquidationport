'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { apiFetch } from '../../../lib/api';
import { getCleanErrorMessage } from '../../../lib/error-utils';

type ChatSenderRole = 'user' | 'admin' | 'bot';

interface ChatMessageRecord {
  id: string;
  sender: ChatSenderRole;
  senderName: string;
  text: string;
  createdAt: string;
}

interface AdminChatThreadSummary {
  id: string;
  userId: string | null;
  customerName: string;
  customerEmail: string | null;
  status: 'open' | 'resolved';
  unreadByAdmin: number;
  unreadByCustomer: number;
  messageCount: number;
  lastMessage: ChatMessageRecord | null;
  createdAt: string;
  updatedAt: string;
  clearedAt: string | null;
}

interface ChatThreadRecord {
  id: string;
  userId: string | null;
  customerName: string;
  customerEmail: string | null;
  status: 'open' | 'resolved';
  unreadByAdmin: number;
  unreadByCustomer: number;
  createdAt: string;
  updatedAt: string;
  clearedAt: string | null;
  messages: ChatMessageRecord[];
}

interface AdminChatListResponse {
  threads: AdminChatThreadSummary[];
  kpis: {
    totalThreads: number;
    openThreads: number;
    unreadThreads: number;
    totalUnreadMessages: number;
  };
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

export default function AdminSupportChatPage() {
  const [threads, setThreads] = useState<AdminChatThreadSummary[]>([]);
  const [kpis, setKpis] = useState({
    totalThreads: 0,
    openThreads: 0,
    unreadThreads: 0,
    totalUnreadMessages: 0,
  });
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [activeThread, setActiveThread] = useState<ChatThreadRecord | null>(null);
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [loadingThread, setLoadingThread] = useState<boolean>(false);
  const [search, setSearch] = useState<string>('');
  const [filter, setFilter] = useState<'all' | 'unread' | 'open' | 'resolved'>('all');
  const [replyText, setReplyText] = useState<string>('');
  const [isSendingReply, setIsSendingReply] = useState<boolean>(false);
  const [isClearing, setIsClearing] = useState<boolean>(false);
  const [confirmClearMode, setConfirmClearMode] = useState<'messages' | 'delete' | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [feedbackToast, setFeedbackToast] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const showToast = useCallback((msg: string) => {
    setFeedbackToast(msg);
    setTimeout(() => {
      setFeedbackToast((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const fetchThreads = useCallback(
    async (silent = false) => {
      try {
        if (!silent) setLoadingList(true);
        const params = new URLSearchParams();
        if (search.trim()) params.set('search', search.trim());
        if (filter !== 'all') params.set('filter', filter);

        const queryStr = params.toString();
        const res = await apiFetch<AdminChatListResponse>(
          `/chat/admin/threads${queryStr ? `?${queryStr}` : ''}`,
          { authScope: 'admin' },
        );

        if (res.data) {
          setThreads(res.data.threads || []);
          if (res.data.kpis) {
            setKpis(res.data.kpis);
          }
          if (!selectedThreadId && res.data.threads && res.data.threads.length > 0) {
            setSelectedThreadId(res.data.threads[0].id);
          }
        }
        setErrorBanner(null);
      } catch (err: unknown) {
        if (!silent) {
          setErrorBanner(getCleanErrorMessage(err, 'Unable to load support conversations.'));
        }
      } finally {
        if (!silent) setLoadingList(false);
      }
    },
    [search, filter, selectedThreadId],
  );

  const fetchActiveThread = useCallback(
    async (threadId: string, silent = false) => {
      try {
        if (!silent) setLoadingThread(true);
        const res = await apiFetch<ChatThreadRecord>(`/chat/admin/threads/${encodeURIComponent(threadId)}`, {
          authScope: 'admin',
        });
        if (res.data) {
          setActiveThread(res.data);
          setThreads((prev) =>
            prev.map((t) => (t.id === threadId ? { ...t, unreadByAdmin: 0 } : t)),
          );
        }
      } catch (err: unknown) {
        if (!silent) {
          setErrorBanner(getCleanErrorMessage(err, 'Unable to load conversation messages.'));
        }
      } finally {
        if (!silent) setLoadingThread(false);
      }
    },
    [],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchThreads();
    }, 150);
    return () => clearTimeout(timer);
  }, [fetchThreads]);

  useEffect(() => {
    if (selectedThreadId) {
      void fetchActiveThread(selectedThreadId);
    } else {
      setActiveThread(null);
    }
  }, [selectedThreadId, fetchActiveThread]);

  // Live polling every 3.5 seconds when tab is visible
  useEffect(() => {
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void fetchThreads(true);
      if (selectedThreadId) {
        void fetchActiveThread(selectedThreadId, true);
      }
    }, 3500);
    return () => clearInterval(interval);
  }, [fetchThreads, fetchActiveThread, selectedThreadId]);

  useEffect(() => {
    if (activeThread?.messages.length && messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [activeThread?.messages.length]);

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || !selectedThreadId || isSendingReply) return;

    const optimisticMsg: ChatMessageRecord = {
      id: `opt_${Date.now()}`,
      sender: 'admin',
      senderName: 'Support Desk',
      text: trimmed,
      createdAt: new Date().toISOString(),
    };

    setReplyText('');
    setIsSendingReply(true);
    setActiveThread((prev) =>
      prev
        ? {
            ...prev,
            status: 'open',
            messages: [...prev.messages, optimisticMsg],
          }
        : prev,
    );

    try {
      const res = await apiFetch<ChatThreadRecord>(
        `/chat/admin/threads/${encodeURIComponent(selectedThreadId)}/reply`,
        {
          method: 'POST',
          authScope: 'admin',
          body: JSON.stringify({ text: trimmed }),
        },
      );
      if (res.data) {
        setActiveThread(res.data);
      }
      void fetchThreads(true);
    } catch (err: unknown) {
      setErrorBanner(getCleanErrorMessage(err, 'Failed to send reply.'));
      void fetchActiveThread(selectedThreadId, true);
    } finally {
      setIsSendingReply(false);
    }
  };

  const handleToggleStatus = async () => {
    if (!activeThread) return;
    const nextStatus = activeThread.status === 'open' ? 'resolved' : 'open';
    try {
      const res = await apiFetch<ChatThreadRecord>(
        `/chat/admin/threads/${encodeURIComponent(activeThread.id)}/status`,
        {
          method: 'PATCH',
          authScope: 'admin',
          body: JSON.stringify({ status: nextStatus }),
        },
      );
      if (res.data) {
        setActiveThread(res.data);
        showToast(`Conversation marked as ${nextStatus}.`);
        void fetchThreads(true);
      }
    } catch (err: unknown) {
      setErrorBanner(getCleanErrorMessage(err, 'Failed to update conversation status.'));
    }
  };

  const handleExecuteClear = async (deleteThread: boolean) => {
    if (!activeThread || isClearing) return;
    setIsClearing(true);
    try {
      const targetId = activeThread.id;
      await apiFetch(
        `/chat/admin/threads/${encodeURIComponent(targetId)}/messages?deleteThread=${deleteThread ? 'true' : 'false'}`,
        {
          method: 'DELETE',
          authScope: 'admin',
        },
      );
      setConfirmClearMode(null);

      if (deleteThread) {
        showToast('Conversation and all messages permanently deleted.');
        setSelectedThreadId(null);
        setActiveThread(null);
      } else {
        showToast('All chat messages cleared for this conversation.');
        await fetchActiveThread(targetId, true);
      }
      await fetchThreads(true);
    } catch (err: unknown) {
      setErrorBanner(getCleanErrorMessage(err, 'Failed to clear chat messages.'));
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-neutral-900">
            Support Live Chat
          </h2>
          <p className="text-sm text-neutral-500 mt-0.5">
            Persistent customer and visitor conversations. Messages remain stored until cleared by an administrator.
          </p>
        </div>

        {/* KPI Pills */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="bg-white border border-neutral-200 rounded-xl px-4 py-2 shadow-xs flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
            <span className="text-xs font-medium text-neutral-500">Active Threads:</span>
            <span className="text-sm font-bold text-neutral-900">{kpis.openThreads}</span>
          </div>
          <div className="bg-white border border-neutral-200 rounded-xl px-4 py-2 shadow-xs flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-rose-500" />
            <span className="text-xs font-medium text-neutral-500">Unread Inquiries:</span>
            <span className="text-sm font-bold text-rose-600">{kpis.totalUnreadMessages}</span>
          </div>
        </div>
      </div>

      {feedbackToast && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 rounded-xl text-sm font-medium flex items-center justify-between">
          <span>{feedbackToast}</span>
          <button
            type="button"
            onClick={() => setFeedbackToast(null)}
            className="text-emerald-600 hover:text-emerald-900 text-xs font-bold"
          >
            Dismiss
          </button>
        </div>
      )}

      {errorBanner && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 px-4 py-3 rounded-xl text-sm flex items-center justify-between">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="text-rose-600 hover:text-rose-900 text-xs font-bold"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Split Console */}
      <div className="bg-white border border-neutral-200 rounded-2xl shadow-xs overflow-hidden grid grid-cols-1 lg:grid-cols-12 min-h-144">
        {/* Left Sidebar: Thread List */}
        <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-neutral-200 flex flex-col">
          {/* Search & Filters */}
          <div className="p-4 border-b border-neutral-200 space-y-3 bg-neutral-50/60">
            <div className="relative">
              <i className="fi fi-rr-search absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-400 text-xs" />
              <input
                type="text"
                placeholder="Search customer, email, or message..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full bg-white border border-neutral-200 rounded-xl pl-9 pr-3 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-neutral-900"
              />
            </div>

            <div className="flex gap-1.5">
              {(['all', 'unread', 'open', 'resolved'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setFilter(tab)}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold capitalize transition-colors ${
                    filter === tab
                      ? 'bg-neutral-900 text-white'
                      : 'bg-white border border-neutral-200 text-neutral-600 hover:bg-neutral-100'
                  }`}
                >
                  {tab}
                </button>
              ))}
            </div>
          </div>

          {/* Threads List */}
          <div className="flex-1 overflow-y-auto divide-y divide-neutral-100 max-h-136">
            {loadingList && threads.length === 0 ? (
              <div className="p-8 text-center text-sm text-neutral-400">
                Loading conversations...
              </div>
            ) : threads.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <i className="fi fi-rr-messages text-2xl text-neutral-300 block" />
                <p className="text-sm font-medium text-neutral-600">No conversations found</p>
                <p className="text-xs text-neutral-400">
                  New customer messages from the storefront chat widget will appear here automatically.
                </p>
              </div>
            ) : (
              threads.map((item) => {
                const isSelected = item.id === selectedThreadId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedThreadId(item.id);
                      setConfirmClearMode(null);
                    }}
                    className={`w-full text-left p-4 transition-colors flex flex-col gap-1.5 ${
                      isSelected
                        ? 'bg-neutral-900/5 border-l-4 border-l-neutral-900'
                        : 'hover:bg-neutral-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-bold text-sm text-neutral-900 truncate">
                          {item.customerName}
                        </span>
                        {item.userId && (
                          <span className="px-1.5 py-0.5 text-xs font-semibold bg-indigo-50 text-indigo-700 rounded-md shrink-0">
                            Buyer
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {item.unreadByAdmin > 0 && (
                          <span className="px-2 py-0.5 text-xs font-bold bg-rose-500 text-white rounded-full">
                            {item.unreadByAdmin}
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 text-xs font-medium rounded-full capitalize ${
                            item.status === 'open'
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-neutral-100 text-neutral-600'
                          }`}
                        >
                          {item.status}
                        </span>
                      </div>
                    </div>

                    {item.customerEmail && (
                      <span className="text-xs text-neutral-500 truncate">
                        {item.customerEmail}
                      </span>
                    )}

                    <p className="text-xs text-neutral-600 line-clamp-2">
                      {item.lastMessage ? item.lastMessage.text : 'No messages'}
                    </p>

                    <div className="flex items-center justify-between text-xs text-neutral-400 pt-1">
                      <span>{item.messageCount} msgs</span>
                      <span>{formatDateTime(item.updatedAt)}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right Pane: Active Conversation */}
        <div className="lg:col-span-8 flex flex-col bg-neutral-50/40">
          {!activeThread ? (
            <div className="flex-1 flex flex-col items-center justify-center p-12 text-center">
              <div className="w-12 h-12 rounded-2xl bg-neutral-100 text-neutral-400 flex items-center justify-center mb-3">
                <i className="fi fi-rr-messages text-xl" />
              </div>
              <h3 className="text-base font-bold text-neutral-800">
                Select a conversation
              </h3>
              <p className="text-xs text-neutral-500 max-w-sm mt-1">
                Choose a customer thread on the left to read their full persistent message history, send a live reply, or clear messages.
              </p>
            </div>
          ) : (
            <>
              {/* Thread Header */}
              <div className="p-4 bg-white border-b border-neutral-200 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-base text-neutral-900">
                      {activeThread.customerName}
                    </h3>
                    <span
                      className={`px-2 py-0.5 text-xs font-semibold rounded-full capitalize ${
                        activeThread.status === 'open'
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-neutral-100 text-neutral-600'
                      }`}
                    >
                      {activeThread.status}
                    </span>
                    {activeThread.clearedAt && (
                      <span className="px-2 py-0.5 text-xs font-medium bg-amber-50 text-amber-700 rounded-full">
                        Cleared {formatDateTime(activeThread.clearedAt)}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-neutral-500 mt-0.5">
                    {activeThread.customerEmail
                      ? `Email: ${activeThread.customerEmail} • `
                      : 'Guest Session • '}
                    ID: {activeThread.id}
                  </p>
                </div>

                {/* Admin Actions: Mark Resolved / Clear Messages / Delete Thread */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleToggleStatus}
                    className="px-3 py-1.5 text-xs font-semibold rounded-xl border border-neutral-200 bg-white text-neutral-700 hover:bg-neutral-100 transition-colors"
                  >
                    {activeThread.status === 'open' ? 'Mark Resolved' : 'Reopen Thread'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearMode('messages')}
                    className="px-3 py-1.5 text-xs font-semibold rounded-xl border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 transition-colors"
                  >
                    Clear Messages
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearMode('delete')}
                    className="px-3 py-1.5 text-xs font-semibold rounded-xl border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 transition-colors"
                  >
                    Delete Thread
                  </button>
                </div>
              </div>

              {/* Confirmation Bar for Clearing Messages */}
              {confirmClearMode && (
                <div className="bg-rose-50 border-b border-rose-200 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                  <p className="text-xs font-medium text-rose-900">
                    {confirmClearMode === 'delete'
                      ? 'Are you sure you want to permanently delete this entire conversation thread and clear the customer chat?'
                      : 'Are you sure you want to clear all messages in this conversation? This will also reset the customer chat window.'}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isClearing}
                      onClick={() => setConfirmClearMode(null)}
                      className="px-3 py-1 text-xs font-semibold text-neutral-600 hover:text-neutral-900"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={isClearing}
                      onClick={() => handleExecuteClear(confirmClearMode === 'delete')}
                      className="px-3.5 py-1.5 text-xs font-bold rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors"
                    >
                      {isClearing
                        ? 'Clearing...'
                        : confirmClearMode === 'delete'
                          ? 'Yes, Delete Thread'
                          : 'Yes, Clear Messages'}
                    </button>
                  </div>
                </div>
              )}

              {/* Message History */}
              <div className="flex-1 p-5 overflow-y-auto space-y-3 max-h-112">
                {loadingThread ? (
                  <div className="text-center text-sm text-neutral-400 py-8">
                    Loading messages...
                  </div>
                ) : (
                  activeThread.messages.map((msg) => {
                    const isCustomer = msg.sender === 'user';
                    const isAdmin = msg.sender === 'admin';
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col max-w-xl ${
                          isAdmin ? 'ml-auto items-end' : 'mr-auto items-start'
                        }`}
                      >
                        <div className="flex items-center gap-2 mb-1 px-1">
                          <span className="text-xs font-bold text-neutral-700">
                            {isCustomer
                              ? activeThread.customerName
                              : isAdmin
                                ? msg.senderName || 'Support Desk (Admin)'
                                : 'Automated Greeting'}
                          </span>
                          <span className="text-xs text-neutral-400">
                            {formatDateTime(msg.createdAt)}
                          </span>
                        </div>
                        <div
                          className={`rounded-2xl px-4 py-2.5 text-sm whitespace-pre-wrap break-words ${
                            isAdmin
                              ? 'bg-neutral-900 text-white rounded-br-sm shadow-xs'
                              : isCustomer
                                ? 'bg-white border border-neutral-200 text-neutral-900 rounded-bl-sm shadow-xs'
                                : 'bg-neutral-100 border border-neutral-200 text-neutral-600 rounded-bl-sm'
                          }`}
                        >
                          {msg.text}
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Admin Reply Input */}
              <form
                onSubmit={handleSendReply}
                className="p-4 bg-white border-t border-neutral-200 flex gap-3"
              >
                <input
                  type="text"
                  placeholder={`Reply to ${activeThread.customerName}...`}
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  maxLength={4000}
                  className="flex-1 bg-neutral-100 border border-neutral-200 rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-neutral-900"
                />
                <button
                  type="submit"
                  disabled={!replyText.trim() || isSendingReply}
                  className="px-5 py-2.5 bg-neutral-900 text-white text-sm font-semibold rounded-xl hover:bg-neutral-800 disabled:opacity-50 transition-colors shrink-0"
                >
                  {isSendingReply ? 'Sending...' : 'Send Reply'}
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

