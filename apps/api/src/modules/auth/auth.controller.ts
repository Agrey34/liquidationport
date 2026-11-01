import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Req,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import {
  CustomerRegisterDto,
  AdminRegisterDto,
  RegisterDto,
  CheckAccountDto,
} from './dto/register.dto';
import { SupabaseAuthGuard } from '../../common/guards/supabase-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthenticatedRequest } from '../../types/authenticated-request.interface';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * Pre-flight account check: verifies email and phone availability
   * before registration or form progression.
   */
  @Post('check-account')
  @HttpCode(HttpStatus.OK)
  async checkAccount(@Body() dto: CheckAccountDto) {
    return this.authService.checkAccountAvailability(dto.email, dto.phone);
  }

  /**
   * Customer / Wholesale Buyer Registration
   * Explicitly assigns and persists the "BUYER" role.
   */
  @Post('customer/register')
  @HttpCode(HttpStatus.CREATED)
  async registerCustomer(@Body() dto: CustomerRegisterDto) {
    return this.authService.registerCustomer(dto);
  }

  /**
   * Legacy register endpoint (alias to customer registration for backwards compatibility)
   */
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() dto: RegisterDto) {
    return this.authService.registerCustomer(dto);
  }

  /**
   * Administrator Registration
   * Requires structural protection / authorization passcode.
   * Prevents unauthorized escalation to the "ADMIN" role.
   */
  @Post('admin/register')
  @HttpCode(HttpStatus.CREATED)
  async registerAdmin(@Body() dto: AdminRegisterDto) {
    return this.authService.registerAdmin(dto);
  }

  /**
   * Cryptographically verifies administrative privileges for the authenticated caller.
   * Returns 200 OK with admin details if caller possesses verified admin role,
   * otherwise rejects with 401 Unauthorized or 403 Forbidden.
   */
  @Get('admin/verify')
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @HttpCode(HttpStatus.OK)
  async verifyAdmin(@Req() req: AuthenticatedRequest) {
    return {
      status: 'success',
      authenticated: true,
      admin: true,
      user: {
        id: req.user.id,
        email: req.user.email,
        role: req.user.role,
      },
    };
  }
}

