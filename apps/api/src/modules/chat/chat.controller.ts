import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Headers,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ChatService } from './chat.service';
import {
  SendCustomerMessageDto,
  UpdateCustomerProfileDto,
  SendAdminReplyDto,
} from './dto/chat.dto';
import {
  SupabaseAuthGuard,
  OptionalSupabaseAuthGuard,
} from '../../common/guards/supabase-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../types/authenticated-request.interface';

@Controller('chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  /**
   * Storefront Customer / Visitor: Fetch persistent chat session & messages.
   * Supports lightweight delta polling with `?since=<ISO_TIMESTAMP>`.
   */
  @UseGuards(OptionalSupabaseAuthGuard)
  @Get('session')
  async getSession(
    @CurrentUser() user: AuthenticatedUser | null,
    @Headers('x-chat-session-id') headerSessionId?: string,
    @Query('sessionId') querySessionId?: string,
    @Query('since') since?: string,
    @Query('markRead') markRead?: string,
  ) {
    const isBuyer = user && user.role !== 'admin' && user.role !== 'super_admin';
    return this.chatService.getCustomerSession({
      userId: isBuyer ? user.id : null,
      userEmail: isBuyer ? user.email : null,
      sessionId: querySessionId || headerSessionId || null,
      since,
      markRead: markRead === 'true' || markRead === '1',
    });
  }

  /**
   * Storefront Customer / Visitor: Send a chat message.
   * Persists in PostgreSQL until explicitly cleared by an administrator.
   */
  @UseGuards(OptionalSupabaseAuthGuard)
  @Throttle({ short: { limit: 5, ttl: 1000 }, medium: { limit: 25, ttl: 10000 } })
  @Post('messages')
  @HttpCode(HttpStatus.OK)
  async sendMessage(
    @CurrentUser() user: AuthenticatedUser | null,
    @Headers('x-chat-session-id') headerSessionId: string | undefined,
    @Query('sessionId') querySessionId: string | undefined,
    @Body() dto: SendCustomerMessageDto,
  ) {
    const isBuyer = user && user.role !== 'admin' && user.role !== 'super_admin';
    return this.chatService.sendCustomerMessage({
      userId: isBuyer ? user.id : null,
      userEmail: isBuyer ? user.email : null,
      sessionId: dto.sessionId || querySessionId || headerSessionId || null,
      dto,
    });
  }

  /**
   * Storefront Customer / Visitor: Update their display name or email on the chat thread.
   */
  @UseGuards(OptionalSupabaseAuthGuard)
  @Patch('profile')
  async updateProfile(
    @CurrentUser() user: AuthenticatedUser | null,
    @Headers('x-chat-session-id') headerSessionId: string | undefined,
    @Query('sessionId') querySessionId: string | undefined,
    @Body() dto: UpdateCustomerProfileDto,
  ) {
    const isBuyer = user && user.role !== 'admin' && user.role !== 'super_admin';
    return this.chatService.updateCustomerProfile({
      userId: isBuyer ? user.id : null,
      userEmail: isBuyer ? user.email : null,
      sessionId: dto.sessionId || querySessionId || headerSessionId || null,
      dto,
    });
  }

  /**
   * Admin: List all persistent customer chat threads with KPIs.
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin/threads')
  async getAdminThreads(
    @Query('search') search?: string,
    @Query('filter') filter?: string,
  ) {
    return this.chatService.getAdminThreads({ search, filter });
  }

  /**
   * Admin: Retrieve full conversation messages for a specific thread and mark read.
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin/threads/:threadId')
  async getAdminThread(@Param('threadId') threadId: string) {
    return this.chatService.getAdminThreadById(threadId);
  }

  /**
   * Admin: Send a live reply to a customer thread.
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Post('admin/threads/:threadId/reply')
  @HttpCode(HttpStatus.OK)
  async sendAdminReply(
    @Param('threadId') threadId: string,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: SendAdminReplyDto,
  ) {
    return this.chatService.sendAdminReply({
      threadId,
      adminId: admin.id,
      adminEmail: admin.email,
      text: dto.text,
    });
  }

  /**
   * Admin: Update thread status ('open' | 'resolved').
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Patch('admin/threads/:threadId/status')
  async updateThreadStatus(
    @Param('threadId') threadId: string,
    @Body() body: { status?: 'open' | 'resolved' },
  ) {
    const status = body?.status === 'resolved' ? 'resolved' : 'open';
    return this.chatService.updateThreadStatus({ threadId, status });
  }

  /**
   * Admin: Clear all messages in a conversation (or delete the thread if `?deleteThread=true`).
   * Only administrators can clear chat history.
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete('admin/threads/:threadId/messages')
  async clearThreadMessages(
    @Param('threadId') threadId: string,
    @CurrentUser() admin: AuthenticatedUser,
    @Query('deleteThread') deleteThread?: string,
  ) {
    return this.chatService.clearThreadMessages({
      threadId,
      adminId: admin.id,
      adminEmail: admin.email,
      deleteThread: deleteThread === 'true' || deleteThread === '1',
    });
  }
}

