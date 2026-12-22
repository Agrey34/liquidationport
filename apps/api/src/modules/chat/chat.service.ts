import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  Inject,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { CACHE_SERVICE, ICacheService } from '../../common/cache/cache.interface';
import {
  SendCustomerMessageDto,
  UpdateCustomerProfileDto,
} from './dto/chat.dto';

export type ChatSenderRole = 'user' | 'admin' | 'bot';

export interface ChatMessageRecord {
  id: string;
  sender: ChatSenderRole;
  senderName: string;
  text: string;
  createdAt: string;
  clientMessageId?: string;
}

export interface ChatThreadRecord {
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

export interface CustomerChatSessionResponse {
  threadId: string;
  unchanged?: boolean;
  customerName: string;
  customerEmail: string | null;
  status: 'open' | 'resolved';
  unreadByCustomer: number;
  updatedAt: string;
  clearedAt: string | null;
  messages: ChatMessageRecord[];
}

export interface AdminChatThreadSummary {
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

export interface AdminChatListResponse {
  threads: AdminChatThreadSummary[];
  kpis: {
    totalThreads: number;
    openThreads: number;
    unreadThreads: number;
    totalUnreadMessages: number;
  };
}

const CHAT_KEY_PREFIX = 'chat_thread:';
const WELCOME_TEXT = 'Hi there! How can we help you with your liquidation sourcing today?';
const AUTO_ACK_TEXT =
  'Thanks for reaching out! Your message has been received by our liquidation support desk. An administrator will reply here shortly.';
const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_MESSAGES_PER_THREAD = 500;
const MISSING_THREAD_TTL_MS = 60_000;
const MAX_MISSING_THREADS = 500;

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  /**
   * Fast in-process read-through cache for active chat threads.
   * Ensures sub-millisecond delta polling (`?since=`) without hitting PostgreSQL on every poll,
   * while writes always persist durably to PostgreSQL (`settings` table) first.
   */
  private readonly memoryThreads = new Map<string, ChatThreadRecord>();
  private readonly missingThreads = new Map<string, number>();
  private allThreadsHydrated = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(CACHE_SERVICE) private readonly cacheService?: ICacheService,
  ) {}

  private buildSettingKey(threadId: string): string {
    return `${CHAT_KEY_PREFIX}${threadId}`;
  }

  private createDefaultWelcomeMessage(timestamp?: string): ChatMessageRecord {
    return {
      id: 'welcome-msg',
      sender: 'bot',
      senderName: 'Liquidation Port Support',
      text: WELCOME_TEXT,
      createdAt: timestamp || new Date().toISOString(),
    };
  }

  private normalizeThreadId(
    userId?: string | null,
    rawSessionId?: string | null,
  ): string {
    if (userId && typeof userId === 'string' && userId.trim().length > 0) {
      return `user_${userId.trim()}`;
    }
    if (rawSessionId && typeof rawSessionId === 'string') {
      const cleaned = rawSessionId.trim();
      if (SESSION_ID_REGEX.test(cleaned)) {
        return cleaned.startsWith('guest_') || cleaned.startsWith('user_')
          ? cleaned
          : `guest_${cleaned}`;
      }
    }
    return `guest_${randomUUID().replace(/-/g, '')}`;
  }

  private createInitialThread(
    threadId: string,
    userId: string | null,
    customerName?: string | null,
    customerEmail?: string | null,
  ): ChatThreadRecord {
    const now = new Date().toISOString();
    const shortSuffix = threadId.replace(/^(guest_|user_)/, '').slice(0, 6).toUpperCase();
    return {
      id: threadId,
      userId,
      customerName: customerName?.trim() || (userId ? 'Verified Buyer' : `Visitor #${shortSuffix}`),
      customerEmail: customerEmail?.trim().toLowerCase() || null,
      status: 'open',
      unreadByAdmin: 0,
      unreadByCustomer: 0,
      createdAt: now,
      updatedAt: now,
      clearedAt: null,
      messages: [this.createDefaultWelcomeMessage(now)],
    };
  }

  private parseThreadRecord(rawJson: string | null | undefined): ChatThreadRecord | null {
    if (!rawJson || typeof rawJson !== 'string') return null;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (typeof parsed !== 'object' || parsed === null) return null;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.id !== 'string' || !Array.isArray(obj.messages)) {
        return null;
      }

      const messages: ChatMessageRecord[] = [];
      for (const item of obj.messages) {
        if (typeof item === 'object' && item !== null) {
          const msg = item as Record<string, unknown>;
          const sender: ChatSenderRole =
            msg.sender === 'user' || msg.sender === 'admin' || msg.sender === 'bot'
              ? msg.sender
              : 'bot';
          if (typeof msg.text === 'string' && msg.text.trim().length > 0) {
            messages.push({
              id: typeof msg.id === 'string' ? msg.id : randomUUID(),
              sender,
              senderName:
                typeof msg.senderName === 'string'
                  ? msg.senderName
                  : sender === 'user'
                    ? 'Customer'
                    : 'Liquidation Port Support',
              text: msg.text,
              createdAt:
                typeof msg.createdAt === 'string' ? msg.createdAt : new Date().toISOString(),
              ...(typeof msg.clientMessageId === 'string'
                ? { clientMessageId: msg.clientMessageId }
                : {}),
            });
          }
        }
      }

      const now = new Date().toISOString();
      return {
        id: obj.id,
        userId: typeof obj.userId === 'string' ? obj.userId : null,
        customerName:
          typeof obj.customerName === 'string' && obj.customerName.trim().length > 0
            ? obj.customerName
            : 'Visitor',
        customerEmail:
          typeof obj.customerEmail === 'string' && obj.customerEmail.trim().length > 0
            ? obj.customerEmail
            : null,
        status: obj.status === 'resolved' ? 'resolved' : 'open',
        unreadByAdmin: typeof obj.unreadByAdmin === 'number' ? Math.max(0, obj.unreadByAdmin) : 0,
        unreadByCustomer:
          typeof obj.unreadByCustomer === 'number' ? Math.max(0, obj.unreadByCustomer) : 0,
        createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : now,
        updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : now,
        clearedAt: typeof obj.clearedAt === 'string' ? obj.clearedAt : null,
        messages: messages.length > 0 ? messages : [this.createDefaultWelcomeMessage(now)],
      };
    } catch {
      return null;
    }
  }

  private async loadThreadFromDb(threadId: string): Promise<ChatThreadRecord | null> {
    const cached = this.memoryThreads.get(threadId);
    if (cached) {
      return cached;
    }

    const missingUntil = this.missingThreads.get(threadId);
    if (missingUntil !== undefined) {
      if (missingUntil > Date.now()) {
        return null;
      }
      this.missingThreads.delete(threadId);
    }

    const key = this.buildSettingKey(threadId);
    try {
      const setting = await this.prisma.setting.findUnique({
        where: { key },
      });
      if (!setting || !setting.value) {
        if (this.missingThreads.size >= MAX_MISSING_THREADS) {
          const oldestKey = this.missingThreads.keys().next().value;
          if (oldestKey !== undefined) {
            this.missingThreads.delete(oldestKey);
          }
        }
        this.missingThreads.set(threadId, Date.now() + MISSING_THREAD_TTL_MS);
        return null;
      }
      const parsed = this.parseThreadRecord(setting.value);
      if (parsed) {
        this.missingThreads.delete(threadId);
        this.memoryThreads.set(threadId, parsed);
      }
      return parsed;
    } catch (error: unknown) {
      this.logger.warn(
        `Failed to read chat thread ${threadId}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return null;
    }
  }

  private async saveThreadToDb(thread: ChatThreadRecord): Promise<ChatThreadRecord> {
    const key = this.buildSettingKey(thread.id);
    const serialized = JSON.stringify(thread);

    await this.prisma.setting.upsert({
      where: { key },
      update: { value: serialized },
      create: { key, value: serialized },
    });

    this.missingThreads.delete(thread.id);
    this.memoryThreads.set(thread.id, thread);
    if (this.cacheService) {
      await this.cacheService.set(key, thread, { ttlSeconds: 3600 });
    }
    return thread;
  }

  private async resolveBuyerIdentity(
    userId?: string | null,
    fallbackEmail?: string | null,
  ): Promise<{ name?: string; email?: string }> {
    if (!userId) {
      return { email: fallbackEmail || undefined };
    }
    try {
      const userRecord = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { firstName: true, lastName: true, companyName: true, email: true },
      });
      const fullName = [userRecord?.firstName, userRecord?.lastName]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(' ');
      return {
        name: fullName || userRecord?.companyName || undefined,
        email: userRecord?.email || fallbackEmail || undefined,
      };
    } catch {
      return { email: fallbackEmail || undefined };
    }
  }

  /**
   * Customer: Get or initialize persistent chat session.
   * Supports lightweight delta polling via `since` ISO timestamp.
   */
  async getCustomerSession(params: {
    userId?: string | null;
    userEmail?: string | null;
    sessionId?: string | null;
    since?: string;
    markRead?: boolean;
  }): Promise<CustomerChatSessionResponse> {
    const threadId = this.normalizeThreadId(params.userId, params.sessionId);
    const guestThreadId =
      params.userId && params.sessionId
        ? this.normalizeThreadId(null, params.sessionId)
        : null;

    // Fetch user thread (and optional guest thread for login adoption) in parallel
    const shouldCheckGuestThread = Boolean(guestThreadId && guestThreadId !== threadId);
    const [loadedUserThread, loadedGuestThread] = await Promise.all([
      this.loadThreadFromDb(threadId),
      shouldCheckGuestThread && guestThreadId
        ? this.loadThreadFromDb(guestThreadId)
        : Promise.resolve(null),
    ]);
    let thread = loadedUserThread;

    // If user just logged in and had a guest thread with messages, adopt it if user thread doesn't exist yet
    if (
      !thread &&
      params.userId &&
      loadedGuestThread &&
      loadedGuestThread.messages.some((m) => m.sender === 'user')
    ) {
      const buyerInfo = await this.resolveBuyerIdentity(params.userId, params.userEmail);
      thread = {
        ...loadedGuestThread,
        id: threadId,
        userId: params.userId,
        customerName: buyerInfo.name || loadedGuestThread.customerName,
        customerEmail: buyerInfo.email || loadedGuestThread.customerEmail,
        updatedAt: new Date().toISOString(),
      };
      await this.saveThreadToDb(thread);
    }

    if (!thread) {
      const buyerInfo = await this.resolveBuyerIdentity(params.userId, params.userEmail);
      const ephemeral = this.createInitialThread(
        threadId,
        params.userId || null,
        buyerInfo.name,
        buyerInfo.email,
      );

      return {
        threadId: ephemeral.id,
        customerName: ephemeral.customerName,
        customerEmail: ephemeral.customerEmail,
        status: ephemeral.status,
        unreadByCustomer: 0,
        updatedAt: ephemeral.updatedAt,
        clearedAt: ephemeral.clearedAt,
        messages: ephemeral.messages,
      };
    }

    // Mark customer unread messages as read when widget is open
    if (params.markRead && thread.unreadByCustomer > 0) {
      thread = {
        ...thread,
        unreadByCustomer: 0,
      };
      await this.saveThreadToDb(thread);
    }

    // Fast delta check: if client already has the latest state, return unchanged: true
    if (params.since) {
      const sinceMs = Date.parse(params.since);
      const updatedMs = Date.parse(thread.updatedAt);
      const clearedMs = thread.clearedAt ? Date.parse(thread.clearedAt) : 0;
      if (
        !Number.isNaN(sinceMs) &&
        !Number.isNaN(updatedMs) &&
        sinceMs >= updatedMs &&
        sinceMs >= clearedMs
      ) {
        return {
          threadId: thread.id,
          unchanged: true,
          customerName: thread.customerName,
          customerEmail: thread.customerEmail,
          status: thread.status,
          unreadByCustomer: thread.unreadByCustomer,
          updatedAt: thread.updatedAt,
          clearedAt: thread.clearedAt,
          messages: [],
        };
      }
    }

    return {
      threadId: thread.id,
      customerName: thread.customerName,
      customerEmail: thread.customerEmail,
      status: thread.status,
      unreadByCustomer: thread.unreadByCustomer,
      updatedAt: thread.updatedAt,
      clearedAt: thread.clearedAt,
      messages: thread.messages,
    };
  }

  /**
   * Customer: Send a message and persist it in PostgreSQL until cleared by admin.
   */
  async sendCustomerMessage(params: {
    userId?: string | null;
    userEmail?: string | null;
    sessionId?: string | null;
    dto: SendCustomerMessageDto;
  }): Promise<CustomerChatSessionResponse> {
    const trimmedText = params.dto.text?.trim();
    if (!trimmedText) {
      throw new BadRequestException('Message cannot be empty');
    }

    const effectiveSessionId = params.dto.sessionId || params.sessionId;
    const threadId = this.normalizeThreadId(params.userId, effectiveSessionId);
    const buyerInfo = await this.resolveBuyerIdentity(params.userId, params.userEmail);

    let thread = await this.loadThreadFromDb(threadId);
    if (!thread) {
      thread = this.createInitialThread(
        threadId,
        params.userId || null,
        params.dto.customerName || buyerInfo.name,
        params.dto.customerEmail || buyerInfo.email,
      );
    }

    // Deduplicate if client retries with the same clientMessageId
    if (
      params.dto.clientMessageId &&
      thread.messages.some((m) => m.clientMessageId === params.dto.clientMessageId)
    ) {
      return {
        threadId: thread.id,
        customerName: thread.customerName,
        customerEmail: thread.customerEmail,
        status: thread.status,
        unreadByCustomer: thread.unreadByCustomer,
        updatedAt: thread.updatedAt,
        clearedAt: thread.clearedAt,
        messages: thread.messages,
      };
    }

    const hadUserMessagesBefore = thread.messages.some((m) => m.sender === 'user');
    const now = new Date().toISOString();

    const updatedName =
      params.dto.customerName?.trim() ||
      buyerInfo.name ||
      thread.customerName;
    const updatedEmail =
      params.dto.customerEmail?.trim().toLowerCase() ||
      buyerInfo.email ||
      thread.customerEmail;

    const userMsg: ChatMessageRecord = {
      id: randomUUID(),
      sender: 'user',
      senderName: updatedName,
      text: trimmedText,
      createdAt: now,
      ...(params.dto.clientMessageId ? { clientMessageId: params.dto.clientMessageId } : {}),
    };

    const nextMessages: ChatMessageRecord[] = [...thread.messages, userMsg];

    // Provide an instant automated receipt message on the first customer inquiry in a thread
    if (!hadUserMessagesBefore) {
      const ackTime = new Date(Date.now() + 5).toISOString();
      nextMessages.push({
        id: randomUUID(),
        sender: 'bot',
        senderName: 'Liquidation Port Support',
        text: AUTO_ACK_TEXT,
        createdAt: ackTime,
      });
    }

    const boundedMessages =
      nextMessages.length > MAX_MESSAGES_PER_THREAD
        ? nextMessages.slice(nextMessages.length - MAX_MESSAGES_PER_THREAD)
        : nextMessages;

    const updatedTimestamp = boundedMessages[boundedMessages.length - 1]?.createdAt || now;
    const updatedThread: ChatThreadRecord = {
      ...thread,
      userId: params.userId || thread.userId,
      customerName: updatedName,
      customerEmail: updatedEmail,
      status: 'open',
      unreadByAdmin: thread.unreadByAdmin + 1,
      unreadByCustomer: 0,
      updatedAt: updatedTimestamp,
      messages: boundedMessages,
    };

    await this.saveThreadToDb(updatedThread);

    return {
      threadId: updatedThread.id,
      customerName: updatedThread.customerName,
      customerEmail: updatedThread.customerEmail,
      status: updatedThread.status,
      unreadByCustomer: updatedThread.unreadByCustomer,
      updatedAt: updatedThread.updatedAt,
      clearedAt: updatedThread.clearedAt,
      messages: updatedThread.messages,
    };
  }

  /**
   * Customer: Update contact details (name/email) on their active thread.
   */
  async updateCustomerProfile(params: {
    userId?: string | null;
    userEmail?: string | null;
    sessionId?: string | null;
    dto: UpdateCustomerProfileDto;
  }): Promise<CustomerChatSessionResponse> {
    const effectiveSessionId = params.dto.sessionId || params.sessionId;
    const threadId = this.normalizeThreadId(params.userId, effectiveSessionId);
    const buyerInfo = await this.resolveBuyerIdentity(params.userId, params.userEmail);

    let thread = await this.loadThreadFromDb(threadId);
    if (!thread) {
      thread = this.createInitialThread(
        threadId,
        params.userId || null,
        params.dto.customerName || buyerInfo.name,
        params.dto.customerEmail || buyerInfo.email,
      );
    } else {
      thread = {
        ...thread,
        customerName:
          params.dto.customerName?.trim() || buyerInfo.name || thread.customerName,
        customerEmail:
          params.dto.customerEmail?.trim().toLowerCase() ||
          buyerInfo.email ||
          thread.customerEmail,
        updatedAt: new Date().toISOString(),
      };
    }

    await this.saveThreadToDb(thread);

    return {
      threadId: thread.id,
      customerName: thread.customerName,
      customerEmail: thread.customerEmail,
      status: thread.status,
      unreadByCustomer: thread.unreadByCustomer,
      updatedAt: thread.updatedAt,
      clearedAt: thread.clearedAt,
      messages: thread.messages,
    };
  }

  /**
   * Hydrate all persistent threads from PostgreSQL `settings` table into memory.
   */
  private async ensureAllThreadsHydrated(): Promise<void> {
    if (this.allThreadsHydrated) return;
    try {
      const settings = await this.prisma.setting.findMany({
        where: {
          key: { startsWith: CHAT_KEY_PREFIX },
        },
      });
      for (const item of settings) {
        const parsed = this.parseThreadRecord(item.value);
        if (parsed) {
          this.memoryThreads.set(parsed.id, parsed);
        }
      }
      this.allThreadsHydrated = true;
    } catch (error: unknown) {
      this.logger.warn(
        `Failed to hydrate chat threads: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Admin: List all persistent customer chat threads with KPIs and search/filtering.
   */
  async getAdminThreads(params?: {
    search?: string;
    filter?: string;
  }): Promise<AdminChatListResponse> {
    await this.ensureAllThreadsHydrated();

    const allThreads = Array.from(this.memoryThreads.values()).filter(
      (t) => t.messages.length > 0,
    );

    const kpis = {
      totalThreads: allThreads.length,
      openThreads: allThreads.filter((t) => t.status === 'open').length,
      unreadThreads: allThreads.filter((t) => t.unreadByAdmin > 0).length,
      totalUnreadMessages: allThreads.reduce((sum, t) => sum + t.unreadByAdmin, 0),
    };

    let filtered = allThreads;
    const filterMode = params?.filter?.toLowerCase();
    if (filterMode === 'unread') {
      filtered = filtered.filter((t) => t.unreadByAdmin > 0);
    } else if (filterMode === 'open') {
      filtered = filtered.filter((t) => t.status === 'open');
    } else if (filterMode === 'resolved') {
      filtered = filtered.filter((t) => t.status === 'resolved');
    }

    if (params?.search && params.search.trim().length > 0) {
      const q = params.search.trim().toLowerCase();
      filtered = filtered.filter(
        (t) =>
          t.customerName.toLowerCase().includes(q) ||
          (t.customerEmail && t.customerEmail.toLowerCase().includes(q)) ||
          t.id.toLowerCase().includes(q) ||
          t.messages.some((m) => m.text.toLowerCase().includes(q)),
      );
    }

    filtered.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    const summaries: AdminChatThreadSummary[] = filtered.map((t) => ({
      id: t.id,
      userId: t.userId,
      customerName: t.customerName,
      customerEmail: t.customerEmail,
      status: t.status,
      unreadByAdmin: t.unreadByAdmin,
      unreadByCustomer: t.unreadByCustomer,
      messageCount: t.messages.length,
      lastMessage: t.messages.length > 0 ? t.messages[t.messages.length - 1] : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      clearedAt: t.clearedAt,
    }));

    return {
      threads: summaries,
      kpis,
    };
  }

  /**
   * Admin: Retrieve full conversation messages for a specific thread and mark read by admin.
   */
  async getAdminThreadById(threadId: string): Promise<ChatThreadRecord> {
    const thread = await this.loadThreadFromDb(threadId);
    if (!thread) {
      throw new NotFoundException(`Chat thread ${threadId} not found`);
    }

    if (thread.unreadByAdmin > 0) {
      const markedRead: ChatThreadRecord = {
        ...thread,
        unreadByAdmin: 0,
      };
      await this.saveThreadToDb(markedRead);
      return markedRead;
    }

    return thread;
  }

  /**
   * Admin: Reply to a customer thread in real time.
   */
  async sendAdminReply(params: {
    threadId: string;
    adminId: string;
    adminEmail?: string;
    text: string;
  }): Promise<ChatThreadRecord> {
    const trimmedText = params.text?.trim();
    if (!trimmedText) {
      throw new BadRequestException('Reply message cannot be empty');
    }

    const thread = await this.loadThreadFromDb(params.threadId);
    if (!thread) {
      throw new NotFoundException(`Chat thread ${params.threadId} not found`);
    }

    const now = new Date().toISOString();
    const adminMsg: ChatMessageRecord = {
      id: randomUUID(),
      sender: 'admin',
      senderName: 'Support Desk',
      text: trimmedText,
      createdAt: now,
    };

    const nextMessages = [...thread.messages, adminMsg];
    const boundedMessages =
      nextMessages.length > MAX_MESSAGES_PER_THREAD
        ? nextMessages.slice(nextMessages.length - MAX_MESSAGES_PER_THREAD)
        : nextMessages;

    const updatedThread: ChatThreadRecord = {
      ...thread,
      status: 'open',
      unreadByAdmin: 0,
      unreadByCustomer: thread.unreadByCustomer + 1,
      updatedAt: now,
      messages: boundedMessages,
    };

    await this.saveThreadToDb(updatedThread);
    return updatedThread;
  }

  /**
   * Admin: Update thread status ('open' | 'resolved').
   */
  async updateThreadStatus(params: {
    threadId: string;
    status: 'open' | 'resolved';
  }): Promise<ChatThreadRecord> {
    const thread = await this.loadThreadFromDb(params.threadId);
    if (!thread) {
      throw new NotFoundException(`Chat thread ${params.threadId} not found`);
    }

    const updatedThread: ChatThreadRecord = {
      ...thread,
      status: params.status,
      unreadByAdmin: 0,
      updatedAt: new Date().toISOString(),
    };

    await this.saveThreadToDb(updatedThread);
    return updatedThread;
  }

  /**
   * Admin: Clear all messages in a conversation (or remove the thread completely).
   * Messages remain persistent until this method is explicitly invoked by an administrator.
   */
  async clearThreadMessages(params: {
    threadId: string;
    adminId: string;
    adminEmail?: string;
    deleteThread?: boolean;
  }): Promise<{ cleared: true; threadId: string; deletedThread: boolean; clearedAt: string }> {
    const thread = await this.loadThreadFromDb(params.threadId);
    if (!thread) {
      throw new NotFoundException(`Chat thread ${params.threadId} not found`);
    }

    const now = new Date().toISOString();
    const key = this.buildSettingKey(params.threadId);

    if (params.deleteThread) {
      try {
        await this.prisma.setting.delete({ where: { key } });
      } catch {
        // Ignore if already deleted
      }
      this.memoryThreads.delete(params.threadId);
      if (this.cacheService) {
        await this.cacheService.del(key);
      }
    } else {
      const resetThread: ChatThreadRecord = {
        ...thread,
        status: 'resolved',
        unreadByAdmin: 0,
        unreadByCustomer: 0,
        updatedAt: now,
        clearedAt: now,
        messages: [this.createDefaultWelcomeMessage(now)],
      };
      await this.saveThreadToDb(resetThread);
    }

    // Record audit log asynchronously
    try {
      await this.prisma.auditLog.create({
        data: {
          userId: params.adminId,
          userName: params.adminEmail || 'Admin',
          userRole: 'admin',
          action: params.deleteThread ? 'DELETE_CHAT_THREAD' : 'CLEAR_CHAT_MESSAGES',
          entity: 'ChatThread',
          details: {
            threadId: params.threadId,
            customerName: thread.customerName,
            customerEmail: thread.customerEmail,
            clearedMessagesCount: thread.messages.length,
            clearedAt: now,
          },
        },
      });
    } catch {
      // Non-blocking audit log write
    }

    return {
      cleared: true,
      threadId: params.threadId,
      deletedThread: Boolean(params.deleteThread),
      clearedAt: now,
    };
  }
}
