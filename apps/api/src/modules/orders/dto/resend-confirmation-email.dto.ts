import { IsEmail, IsOptional, IsString, MaxLength } from 'class-validator';

export class ResendConfirmationEmailDto {
  @IsOptional()
  @IsString()
  @IsEmail()
  @MaxLength(254)
  email?: string;
}

