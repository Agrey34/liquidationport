import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { UpdateAdminDto } from './dto/admin.dto';

@Injectable()
export class AdminsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll() {
    return this.prisma.admin.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const admin = await this.prisma.admin.findUnique({
      where: { id },
    });
    if (!admin) throw new NotFoundException('Admin not found');
    return admin;
  }

  async update(id: string, updateAdminDto: UpdateAdminDto) {
    await this.findOne(id);
    return this.prisma.admin.update({
      where: { id },
      data: updateAdminDto,
    });
  }

  async getDashboardStats() {
    // Use parallel aggregate queries instead of loading all orders into memory.
    // $queryRaw is safe here — no user input is interpolated.
    const [
      revenueResult,
      pendingOrdersCount,
      activeProductsCount,
      totalUsersCount,
      recentOrdersRaw,
    ] = await Promise.all([
      // Aggregate total revenue server-side (excludes cancelled orders, failed payments, and itemless orphans)
      this.prisma.$queryRaw<Array<{ total: string }>>`
        SELECT COALESCE(SUM(o.total), 0)::text AS total
        FROM orders o
        LEFT JOIN payments p ON p.order_id = o.id
        WHERE o.status != 'cancelled'
          AND (p.status IS NULL OR p.status != 'failed')
          AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
      `,
      // Count pending orders that have at least one item
      this.prisma.order.count({
        where: {
          status: 'pending',
          items: { some: {} },
        },
      }),
      // Count active (non-deleted) products
      this.prisma.product.count({ where: { deletedAt: null } }),
      // Count active (non-deleted) users
      this.prisma.user.count({ where: { deletedAt: null } }),
      // Fetch the 5 most recent valid orders with minimal joins
      this.prisma.order.findMany({
        where: {
          items: { some: {} },
        },
        take: 5,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          orderNumber: true,
          total: true,
          status: true,
          createdAt: true,
          customerName: true,
          customerEmail: true,
          user: { select: { email: true } },
          payment: { select: { status: true } },
          items: { select: { id: true }, take: 1 },
        },
      }),
    ]);

    const totalRevenue = Number(revenueResult[0]?.total ?? '0');

    // Format Recent Orders (excluding any orphan orders with 0 items)
    const validRecentOrders = recentOrdersRaw.filter(
      (order) => !Array.isArray(order.items) || order.items.length > 0,
    );

    const recentOrders = validRecentOrders.map((order) => {
      const email = order.customerEmail || order.user?.email || 'Customer';
      const customer =
        order.customerName?.trim() ||
        (email.includes('@') ? email.split('@')[0].replace(/[._-]/g, ' ') : 'Customer');
      
      const now = new Date();
      const orderDate = new Date(order.createdAt);
      const isToday = now.toDateString() === orderDate.toDateString();
      
      const dateStr = isToday
        ? `Today, ${orderDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })}`
        : orderDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

      // Capitalize status for badge display
      const statusCap = order.status.charAt(0).toUpperCase() + order.status.slice(1);

      return {
        id: order.id,
        orderNumber: order.orderNumber,
        customer,
        date: dateStr,
        createdAt: order.createdAt.toISOString(),
        amount: `${Number(order.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        total: Number(order.total),
        currency: 'USD',
        status: statusCap === 'Paid' ? 'Completed' : statusCap,
      };
    });

    return {
      kpis: [
        {
          title: 'Total Revenue',
          value: `$${totalRevenue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
          trend: '+20.1%',
          isPositive: true,
          icon: 'fi fi-rr-dollar',
        },
        {
          title: 'Active Pallets',
          value: activeProductsCount.toString(),
          trend: '+12.5%',
          isPositive: true,
          icon: 'fi fi-rr-box',
        },
        {
          title: 'Registered Users',
          value: totalUsersCount.toString(),
          trend: '+5.4%',
          isPositive: true,
          icon: 'fi fi-rr-users',
        },
        {
          title: 'Pending Orders',
          value: pendingOrdersCount.toString(),
          trend: pendingOrdersCount > 0 ? `+${pendingOrdersCount}` : '0',
          isPositive: pendingOrdersCount === 0,
          icon: 'fi fi-rr-shopping-bag',
        },
      ],
      recentOrders,
    };
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.admin.delete({
      where: { id },
    });
  }
}

