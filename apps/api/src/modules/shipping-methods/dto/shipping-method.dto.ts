import { IsString, IsNotEmpty, IsOptional, IsEnum, IsNumber, IsBoolean, Min, Max, Matches, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';
import { ShippingPricingType } from '@prisma/client';

/** Sanity ceiling for any dollar amount on a shipping method */
const MAX_SHIPPING_AMOUNT = 1_000_000;

export class CreateShippingMethodDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  @Matches(/^[a-z0-9_-]+$/, {
    message: 'Code must contain only lowercase alphanumeric characters, dashes, or underscores',
  })
  code: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  description?: string;

  @IsString()
  @IsOptional()
  @MaxLength(40)
  badge?: string;

  @IsString()
  @IsOptional()
  @MaxLength(80)
  estimatedTransit?: string;

  @IsEnum(ShippingPricingType, {
    message: 'pricingType must be either "fixed" or "percentage"',
  })
  pricingType: ShippingPricingType;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'Rate must be 0 or greater' })
  @Max(MAX_SHIPPING_AMOUNT, { message: `Rate must not exceed ${MAX_SHIPPING_AMOUNT}` })
  @Type(() => Number)
  rate: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'minCharge must be 0 or greater' })
  @Max(MAX_SHIPPING_AMOUNT)
  @IsOptional()
  @Type(() => Number)
  minCharge?: number | null;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'maxCharge must be 0 or greater' })
  @Max(MAX_SHIPPING_AMOUNT)
  @IsOptional()
  @Type(() => Number)
  maxCharge?: number | null;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  sortOrder?: number;
}

export class UpdateShippingMethodDto {
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  @MaxLength(150)
  name?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  description?: string;

  @IsString()
  @IsOptional()
  @MaxLength(40)
  badge?: string;

  @IsString()
  @IsOptional()
  @MaxLength(80)
  estimatedTransit?: string;

  @IsEnum(ShippingPricingType, {
    message: 'pricingType must be either "fixed" or "percentage"',
  })
  @IsOptional()
  pricingType?: ShippingPricingType;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'Rate must be 0 or greater' })
  @Max(MAX_SHIPPING_AMOUNT, { message: `Rate must not exceed ${MAX_SHIPPING_AMOUNT}` })
  @IsOptional()
  @Type(() => Number)
  rate?: number;

  /** Send `null` to clear the floor */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'minCharge must be 0 or greater' })
  @Max(MAX_SHIPPING_AMOUNT)
  @IsOptional()
  @Type(() => Number)
  minCharge?: number | null;

  /** Send `null` to clear the ceiling */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'maxCharge must be 0 or greater' })
  @Max(MAX_SHIPPING_AMOUNT)
  @IsOptional()
  @Type(() => Number)
  maxCharge?: number | null;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @IsNumber()
  @IsOptional()
  @Type(() => Number)
  sortOrder?: number;
}

export class CalculateShippingDto {
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  subtotal: number;

  @IsNumber()
  @Min(1)
  @IsOptional()
  @Type(() => Number)
  palletCount?: number;
}
