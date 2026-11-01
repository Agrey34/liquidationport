import { Controller, Get, Param, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { OrderStatusHistoryService } from './order_status_history.service';
import { SupabaseAuthGuard } from '../../common/guards/supabase-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../types/authenticated-request.interface';

@Controller('order-status-history')
@UseGuards(SupabaseAuthGuard)
export class OrderStatusHistoryController {
  constructor(private readonly orderStatusHistoryService: OrderStatusHistoryService) {}

  @Get('order/:orderId')
  findByOrderId(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ) {
    return this.orderStatusHistoryService.findByOrderId(orderId, user);
  }
}
