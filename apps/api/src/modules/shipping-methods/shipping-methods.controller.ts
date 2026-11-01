import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import { ShippingMethodsService } from './shipping-methods.service';
import {
  CreateShippingMethodDto,
  UpdateShippingMethodDto,
  CalculateShippingDto,
} from './dto/shipping-method.dto';
import { SupabaseAuthGuard } from '../../common/guards/supabase-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';

@Controller('shipping-methods')
export class ShippingMethodsController {
  constructor(private readonly shippingMethodsService: ShippingMethodsService) {}

  /**
   * Public: retrieve active shipping methods for checkout
   */
  @Get()
  findAll() {
    return this.shippingMethodsService.findAllActive();
  }

  /**
   * Calculate dynamic shipping rates for a cart subtotal
   */
  @Post('calculate')
  @HttpCode(200)
  calculateRates(@Body() calculateDto: CalculateShippingDto) {
    return this.shippingMethodsService.calculate(calculateDto);
  }

  /**
   * Admin: Retrieve all shipping methods (including inactive) with usage metrics
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get('admin')
  findAllAdmin() {
    return this.shippingMethodsService.findAllAdmin();
  }

  /**
   * Admin: Get single shipping method details
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.shippingMethodsService.findOne(id);
  }

  /**
   * Admin: Create a new shipping method
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Post()
  create(@Body() createDto: CreateShippingMethodDto) {
    return this.shippingMethodsService.create(createDto);
  }

  /**
   * Admin: Update rate, pricing type, or details of a shipping method
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Patch(':id')
  update(@Param('id') id: string, @Body() updateDto: UpdateShippingMethodDto) {
    return this.shippingMethodsService.update(id, updateDto);
  }

  /**
   * Admin: Delete or deactivate shipping method
   */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.shippingMethodsService.remove(id);
  }
}
