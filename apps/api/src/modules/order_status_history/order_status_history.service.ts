import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AuthenticatedUser } from '../../types/authenticated-request.interface';

@Injectable()
export class OrderStatusHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async findByOrderId(orderId: string, user: AuthenticatedUser) {
    // Validate order exists
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    const role = user.app_metadata?.role || user.role;
    const isAdmin = role === 'admin' || role === 'super_admin';

    if (!isAdmin && order.userId !== user.id) {
      throw new ForbiddenException('You do not have permission to view status history for this order');
    }

    return this.prisma.orderStatusHistory.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
    });
  }
}
