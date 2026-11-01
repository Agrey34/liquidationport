import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Delete,
  UseGuards,
  ParseUUIDPipe,
  Req,
  HttpCode,
} from '@nestjs/common';
import { Request } from 'express';
import { CouponsService } from './coupons.service';
import { CreateCouponDto, ValidateCouponDto } from './dto/coupon.dto';
import { SupabaseAuthGuard, OptionalSupabaseAuthGuard } from '../../common/guards/supabase-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';

interface RequestWithOptionalUser extends Request {
  user?: {
    id: string;
    role?: string;
  };
}

@Controller('coupons')
export class CouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Post()
  create(@Body() createCouponDto: CreateCouponDto) {
    return this.couponsService.create(createCouponDto);
  }

  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get()
  findAll(@Query('search') search?: string) {
    return this.couponsService.findAll(search);
  }

  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.couponsService.findOne(id);
  }

  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.couponsService.remove(id);
  }

  // Public/Customer route to validate a coupon (allows guest or authenticated users)
  @UseGuards(OptionalSupabaseAuthGuard)
  @Post('validate')
  @HttpCode(200)
  validate(
    @Req() req: RequestWithOptionalUser,
    @Body() validateCouponDto: ValidateCouponDto,
  ) {
    return this.couponsService.validateCoupon(
      validateCouponDto.code,
      req.user?.id ?? null,
      validateCouponDto.items,
    );
  }
}
