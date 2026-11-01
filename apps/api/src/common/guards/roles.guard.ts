import { Injectable, CanActivate, ExecutionContext, ForbiddenException, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { PrismaService } from '../../database/prisma.service';
import { AuthenticatedRequest } from '../../types/authenticated-request.interface';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles || requiredRoles.length === 0) {
      return true; // No roles required, access granted
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException('User is not authenticated');
    }

    // Role hierarchy: higher roles inherit all lower role privileges.
    // SECURITY: roles are resolved from verified JWT app_metadata, never client-supplied.
    const roleHierarchy: Record<string, string[]> = {
      super_admin: ['super_admin', 'admin', 'customer', 'buyer'],
      admin: ['admin', 'customer', 'buyer'],
      customer: ['customer', 'buyer'],
      buyer: ['buyer', 'customer'],
    };

    // 1. Primary: Check verified claim from JWT app_metadata (server-set, trusted)
    let userRole: string | undefined = user.app_metadata?.role;
    if (!userRole || userRole === 'authenticated') {
      // Supabase default payload.role is 'authenticated' — not a domain role
      userRole = user.role && user.role !== 'authenticated' ? user.role : undefined;
    }

    // SECURITY MANDATE: NEVER check user_metadata.role — it is client-writable
    // and must never be used for authorization decisions.

    const effectiveRoles = userRole ? (roleHierarchy[userRole] ?? [userRole]) : [];
    let hasRole = requiredRoles.some((role) => effectiveRoles.includes(role));

    // 2. Fallback: Trusted DB lookup when JWT role is absent or stale.
    // Query MUST match by the authenticated user's verified UUID (user.id), NEVER arbitrary email.
    if (!hasRole && user.id && this.prisma) {
      try {
        let adminRecord: { role: string } | null = null;
        if (typeof this.prisma.admin.findUnique === 'function') {
          adminRecord = await this.prisma.admin.findUnique({
            where: { id: user.id },
            select: { role: true },
          });
        }

        if (adminRecord) {
          userRole = adminRecord.role;
        } else if (typeof this.prisma.user.findUnique === 'function') {
          const userRecord = await this.prisma.user.findUnique({
            where: { id: user.id },
            select: { role: true },
          });

          // SECURITY: public.users is customer-scoped and must NEVER grant administrative privileges
          if (userRecord && userRecord.role !== 'admin' && userRecord.role !== 'super_admin') {
            userRole = userRecord.role;
          }
        }

        if (userRole) {
          request.user.role = userRole;
          const dbEffectiveRoles = roleHierarchy[userRole] ?? [userRole];
          hasRole = requiredRoles.some((role) => dbEffectiveRoles.includes(role));
        }
      } catch {
        // Fail closed if database lookup fails
        hasRole = false;
      }
    }

    if (!hasRole) {
      throw new ForbiddenException('Forbidden resource: Insufficient administrative privileges');
    }

    return true;
  }
}
