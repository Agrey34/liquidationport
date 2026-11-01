import { IsNotEmpty, IsOptional, IsString, MaxLength, IsEmail } from 'class-validator';

export class SendCustomerMessageDto {
  @IsString()
  @IsNotEmpty({ message: 'Message text cannot be empty' })
  @MaxLength(2000, { message: 'Message cannot exceed 2000 characters' })
  text!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  sessionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  customerName?: string;

  @IsOptional()
  @IsEmail({}, { message: 'Please provide a valid email address' })
  @MaxLength(160)
  customerEmail?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  clientMessageId?: string;
}

export class UpdateCustomerProfileDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  sessionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  customerName?: string;

  @IsOptional()
  @IsEmail({}, { message: 'Please provide a valid email address' })
  @MaxLength(160)
  customerEmail?: string;
}

export class SendAdminReplyDto {
  @IsString()
  @IsNotEmpty({ message: 'Reply message cannot be empty' })
  @MaxLength(4000, { message: 'Reply cannot exceed 4000 characters' })
  text!: string;
}

