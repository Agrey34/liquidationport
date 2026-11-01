import {
  Controller,
  Post,
  Get,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  Req,
  Headers,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { OrdersService } from './orders.service';
import { CreateOrderDto } from './dto/create-order.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { ResendConfirmationEmailDto } from './dto/resend-confirmation-email.dto';
import { SupabaseAuthGuard, OptionalSupabaseAuthGuard } from '../../common/guards/supabase-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser, AuthenticatedRequest } from '../../types/authenticated-request.interface';

@Controller('orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  /**
   * Place Order: Supports both authenticated buyers and guest checkouts.
   * Atomic Prisma transaction, price snapshotting, stock reservation, and outbox event dispatch.
   */
  @UseGuards(OptionalSupabaseAuthGuard)
  @Post()
  async create(
    @CurrentUser() user: AuthenticatedUser | null,
    @Body() createOrderDto: CreateOrderDto,
    @Headers('x-idempotency-key') xIdempotencyKey?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = xIdempotencyKey || idempotencyKey;
    return this.ordersService.createOrder(user?.id || null, createOrderDto, key);
  }

  /**
   * Public Order Confirmation Lookup: Used by checkout/success to display genuine order
   * details resilient to page refreshes. Protected by UUID + email verification (IDOR-safe).
   */
  @Get(':id/public')
  async findOnePublic(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('email') email?: string,
  ) {
    return this.ordersService.getOrderByIdPublic(id, email);
  }

  /**
   * Customer: Retrieve order confirmation email delivery status.
   * Requires authenticated ownership OR verified guest email matching the order.
   */
  @UseGuards(OptionalSupabaseAuthGuard)
  @Get(':id/email-status')
  async getCustomerEmailStatus(
    @CurrentUser() user: AuthenticatedUser | null,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('email') email?: string,
  ) {
    return this.ordersService.getCustomerOrderEmailStatus(id, user, email);
  }

  /**
   * Customer: Request a confirmation email resend from the order success page.
   * Rate-limited and protected by order ownership or guest email verification.
   */
  @UseGuards(OptionalSupabaseAuthGuard)
  @Throttle({
    short: { limit: 1, ttl: 10000 },
    medium: { limit: 3, ttl: 60000 },
    long: { limit: 5, ttl: 300000 },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':id/resend-confirmation')
  async resendConfirmationEmail(
    @CurrentUser() user: AuthenticatedUser | null,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResendConfirmationEmailDto,
    @Query('email') queryEmail?: string,
  ) {
    return this.ordersService.resendOrderConfirmationForCustomer(
      id,
      user,
      dto?.email || queryEmail,
    );
  }

  /** Admin order list — must be registered before :id to avoid route collision */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin')
  async findAdminOrders(
    @Req() req: AuthenticatedRequest,
    @Query() query: OrderQueryDto,
  ) {
    const requestId =
      (req.headers['x-request-id'] as string | undefined) ?? req.requestId;
    return this.ordersService.getAdminOrders(query, requestId);
  }

  /** Admin: retrieve email delivery diagnostics for a specific order */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin/:id/email-status')
  async getAdminEmailStatus(@Param('id', ParseUUIDPipe) id: string) {
    return this.ordersService.getAdminOrderEmailStatus(id);
  }

  /** Admin: manually retry failed or pending confirmation email for an order */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @HttpCode(HttpStatus.OK)
  @Post('admin/:id/retry-email')
  async retryAdminOrderEmail(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ordersService.retryOrderConfirmationForAdmin(id, user);
  }

  /** Admin: get a single order by ID with full details */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin/:id')
  async findOneAdmin(@Param('id', ParseUUIDPipe) id: string) {
    return this.ordersService.getOrderByIdAdmin(id);
  }

  /** Admin: update order status */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Patch('admin/:id')
  async updateStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateStatusDto: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateOrderStatus(
      id,
      updateStatusDto.status,
      updateStatusDto.note,
      user,
    );
  }

  /** Admin: delete a single order */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete('admin/:id')
  async deleteOrderAdmin(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ordersService.deleteOrderAdmin(id, user);
  }

  /** Admin: bulk delete selected orders or clear all orders */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete('admin')
  async clearOrdersAdmin(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body?: { ids?: string[] },
  ) {
    return this.ordersService.clearOrdersAdmin(user, body?.ids);
  }

  /** Customer: list own orders */
  @UseGuards(SupabaseAuthGuard)
  @Get()
  async findAll(@CurrentUser() user: AuthenticatedUser) {
    return this.ordersService.getUserOrders(user.id);
  }

  /** Customer: get own order by ID (IDOR-safe — service checks ownership) */
  @UseGuards(SupabaseAuthGuard)
  @Get(':id')
  async findOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ordersService.getOrderById(id, user.id);
  }
}
