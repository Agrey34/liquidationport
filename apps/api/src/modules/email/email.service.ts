import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PrismaService } from '../../database/prisma.service';

export type EmailDeliveryStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'ACCEPTED'
  | 'DELIVERED'
  | 'FAILED'
  | 'PERMANENT_FAILURE';

export type EmailType = 'ORDER_CONFIRMATION';

export interface OrderConfirmationItem {
  name: string;
  sku: string;
  quantity: number;
  price: number;
  imageUrl?: string;
}

export interface SendOrderConfirmationEmailDto {
  orderId: string;
  orderNumber?: string;
  customerEmail: string;
  customerName?: string;
  customerPhone?: string;
  shippingAddress?: string;
  shippingMethodName?: string;
  shippingCost?: number;
  subtotal?: number;
  discount?: number;
  tax?: number;
  taxName?: string;
  currency?: string;
  total: number;
  paymentMethod: string;
  orderDate?: string;
  deliveryNotes?: string;
  items: OrderConfirmationItem[];
  notificationId?: string;
  idempotencyKey?: string;
  maxInMemoryRetries?: number;
}

export interface EmailSendResult {
  success: boolean;
  status: EmailDeliveryStatus;
  retryable: boolean;
  messageId?: string;
  error?: string;
  sanitizedError?: string;
  provider?: string;
  ambiguousTimeout?: boolean;
  idempotencyKey?: string;
}

export interface EmailDeliveryInfo {
  orderId: string;
  recipientEmail: string;
  emailType: EmailType;
  status: EmailDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  lastAttemptedAt: string | null;
  lastError: string | null;
  providerMessageId: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  canRetry: boolean;
  customerMessage: string;
  showResendButton: boolean;
}

export interface CustomerEmailDeliveryInfo {
  orderId: string;
  emailType: EmailType;
  status: EmailDeliveryStatus;
  attempts: number;
  lastAttemptedAt: string | null;
  deliveredAt: string | null;
  canRetry: boolean;
  customerMessage: string;
  showResendButton: boolean;
}

/**
 * Masks an email address so application logs never leak raw customer PII.
 */
export function maskEmail(email?: string | null): string {
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    return '***';
  }
  const [local, domain] = email.trim().split('@');
  if (!local || !domain) return '***';
  const visibleLocal =
    local.length <= 2
      ? `${local[0] || '*'}*`
      : `${local[0]}***${local[local.length - 1]}`;
  return `${visibleLocal}@${domain}`;
}

/**
 * Redacts any email addresses or API keys embedded in provider error text.
 */
export function redactSensitiveText(text?: string | null): string {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/re_[a-zA-Z0-9_]{8,}/g, 're_***REDACTED***')
    .replace(
      /([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g,
      (_match, local: string, domain: string) => maskEmail(`${local}@${domain}`),
    );
}

/**
 * Sanitizes raw provider or network errors into safe, concise messages suitable for admin display.
 */
export function sanitizeEmailError(rawError?: string | null): string | null {
  if (!rawError || typeof rawError !== 'string') return null;
  const trimmed = redactSensitiveText(rawError.trim());
  if (!trimmed) return null;

  try {
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const parsed = JSON.parse(trimmed) as { message?: string; name?: string };
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return redactSensitiveText(parsed.message.trim()).slice(0, 280);
      }
    }
  } catch {
    // Not JSON; fall through to string sanitization
  }

  return trimmed.replace(/\s+/g, ' ').slice(0, 280);
}

/**
 * Classifies email delivery failures into transient (retryable) vs permanent failures,
 * and flags ambiguous network timeouts where the provider may have accepted the request.
 */
export function classifyEmailError(
  statusCode: number | null,
  rawError: string,
): {
  retryable: boolean;
  status: 'FAILED' | 'PERMANENT_FAILURE';
  sanitizedError: string;
  ambiguousTimeout: boolean;
} {
  const lower = (rawError || '').toLowerCase();
  const baseSanitized = sanitizeEmailError(rawError) || 'Email delivery failed.';

  // 1. Ambiguous network timeouts (request may have reached Resend before socket closed)
  const isTimeout =
    statusCode === 408 ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('aborted') ||
    lower.includes('aborterror') ||
    lower.includes('etimedout') ||
    lower.includes('esockettimedout') ||
    lower.includes('und_err_headers_timeout');

  if (isTimeout) {
    return {
      retryable: true,
      status: 'FAILED',
      sanitizedError: 'Email provider request timed out. Safe idempotent retry scheduled.',
      ambiguousTimeout: true,
    };
  }

  // 2. Transient network / connectivity errors (connection failed before provider response)
  const isNetworkTransient =
    statusCode === null &&
    (lower.includes('fetch failed') ||
      lower.includes('econnreset') ||
      lower.includes('econnrefused') ||
      lower.includes('eai_again') ||
      lower.includes('enotfound') ||
      lower.includes('epipe') ||
      lower.includes('socket') ||
      lower.includes('network'));

  if (isNetworkTransient) {
    return {
      retryable: true,
      status: 'FAILED',
      sanitizedError: 'Temporary network connectivity error while reaching the email service.',
      ambiguousTimeout: false,
    };
  }

  // 3. HTTP 429 Rate Limit or 5xx Server Errors -> Transient
  if (statusCode === 429) {
    return {
      retryable: true,
      status: 'FAILED',
      sanitizedError: 'Email provider rate limit reached. Automatic retry scheduled.',
      ambiguousTimeout: false,
    };
  }

  if (statusCode !== null && statusCode >= 500) {
    return {
      retryable: true,
      status: 'FAILED',
      sanitizedError: `Email provider server error (HTTP ${statusCode}). Automatic retry scheduled.`,
      ambiguousTimeout: false,
    };
  }

  // 4. Permanent Failures (Invalid recipient, 400, 401, 403, 422 validation errors)
  if (
    lower.includes('invalid recipient') ||
    lower.includes('invalid email') ||
    lower.includes('validation_error') ||
    lower.includes('invalid_parameter') ||
    lower.includes('missing_required_field') ||
    (statusCode !== null && statusCode >= 400 && statusCode < 500)
  ) {
    return {
      retryable: false,
      status: 'PERMANENT_FAILURE',
      sanitizedError: baseSanitized,
      ambiguousTimeout: false,
    };
  }

  // Default fallback for unknown runtime errors: treat as transient up to maxAttempts
  return {
    retryable: true,
    status: 'FAILED',
    sanitizedError: baseSanitized,
    ambiguousTimeout: false,
  };
}

/**
 * Computes exponential backoff with random jitter for background retries.
 */
export function calculateNextRetryAt(
  attempts: number,
  baseDelayMs = 15000,
  maxJitterMs = 5000,
): Date {
  const safeAttempt = Math.max(1, attempts);
  const exponentialDelay = baseDelayMs * Math.pow(2, safeAttempt - 1);
  const jitter = maxJitterMs > 0 ? Math.floor(Math.random() * (maxJitterMs + 1)) : 0;
  return new Date(Date.now() + exponentialDelay + jitter);
}

/**
 * Generates or reuses a Resend-compatible Idempotency-Key.
 * Preserves the existing key when retrying after an ambiguous network timeout
 * (provided the key has not expired Resend's 24h window), and rotates keys on
 * explicit manual retry generations or after definite pre-acceptance failures.
 */
export function buildEmailIdempotencyKey(
  orderId: string,
  options?: {
    existingKey?: string | null;
    existingKeyCreatedAt?: string | null;
    preserveKeyForAmbiguousTimeout?: boolean;
    retryGeneration?: number;
  },
): { key: string; createdAt: string } {
  const SAFE_IDEMPOTENCY_TTL_MS = 20 * 60 * 60 * 1000; // 20h (< Resend 24h expiration)
  const now = Date.now();

  if (
    options?.preserveKeyForAmbiguousTimeout &&
    options.existingKey &&
    typeof options.existingKey === 'string'
  ) {
    const createdAtMs = options.existingKeyCreatedAt
      ? Date.parse(options.existingKeyCreatedAt)
      : now;
    if (!Number.isNaN(createdAtMs) && now - createdAtMs < SAFE_IDEMPOTENCY_TTL_MS) {
      return {
        key: options.existingKey,
        createdAt: options.existingKeyCreatedAt || new Date(now).toISOString(),
      };
    }
  }

  const generation = options?.retryGeneration ?? 0;
  const windowBucket = Math.floor(now / SAFE_IDEMPOTENCY_TTL_MS);
  return {
    key: `order-confirmation-${orderId}-g${generation}-w${windowBucket}`,
    createdAt: new Date(now).toISOString(),
  };
}

/**
 * Maps an EmailDeliveryStatus to the required customer-facing message and button visibility.
 */
export function getOrderEmailStatusPresentation(
  status: EmailDeliveryStatus,
  isCurrentlyProcessing = false,
): { customerMessage: string; showResendButton: boolean } {
  switch (status) {
    case 'DELIVERED':
      return {
        customerMessage: 'Your order confirmation email has been delivered.',
        showResendButton: false,
      };
    case 'PENDING':
    case 'PROCESSING':
    case 'ACCEPTED':
      return {
        customerMessage:
          'Your order has been confirmed. Your confirmation email is being processed.',
        showResendButton: false,
      };
    case 'FAILED':
    case 'PERMANENT_FAILURE':
    default:
      return {
        customerMessage:
          "Your order was successfully recorded, but we couldn't send your confirmation email.",
        showResendButton: !isCurrentlyProcessing,
      };
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Maps an OutboxEvent record (or null) to the canonical EmailDeliveryInfo structure.
 */
export function mapOutboxEventToEmailDeliveryInfo(
  orderId: string,
  recipientEmail: string,
  outboxEvent?: {
    id?: string;
    status?: string;
    attempts?: number;
    lastAttemptedAt?: Date | string | null;
    processedAt?: Date | string | null;
    error?: string | null;
    payload?: unknown;
  } | null,
  maxAttempts = 3,
): EmailDeliveryInfo {
  if (!outboxEvent) {
    const presentation = getOrderEmailStatusPresentation('PENDING', false);
    return {
      orderId,
      recipientEmail,
      emailType: 'ORDER_CONFIRMATION',
      status: 'PENDING',
      attempts: 0,
      maxAttempts,
      lastAttemptedAt: null,
      lastError: null,
      providerMessageId: null,
      nextRetryAt: null,
      deliveredAt: null,
      canRetry: true,
      customerMessage: presentation.customerMessage,
      showResendButton: presentation.showResendButton,
    };
  }

  const payloadObj: Record<string, unknown> = isPlainRecord(outboxEvent.payload)
    ? outboxEvent.payload
    : {};

  const lastAttemptedAtIso =
    outboxEvent.lastAttemptedAt instanceof Date
      ? outboxEvent.lastAttemptedAt.toISOString()
      : typeof outboxEvent.lastAttemptedAt === 'string'
        ? outboxEvent.lastAttemptedAt
        : typeof payloadObj['lastAttemptedAt'] === 'string'
          ? payloadObj['lastAttemptedAt']
          : null;

  const isStalled =
    outboxEvent.status === 'processing' &&
    lastAttemptedAtIso !== null &&
    Date.now() - Date.parse(lastAttemptedAtIso) > 5 * 60 * 1000;

  const isCurrentlyProcessing = outboxEvent.status === 'processing' && !isStalled;
  const attempts = typeof outboxEvent.attempts === 'number' ? outboxEvent.attempts : 0;
  const payloadEmailStatus =
    typeof payloadObj['emailStatus'] === 'string' ? payloadObj['emailStatus'] : null;
  const deliveredAt =
    typeof payloadObj['deliveredAt'] === 'string' ? payloadObj['deliveredAt'] : null;
  const providerMessageId =
    typeof payloadObj['providerMessageId'] === 'string'
      ? payloadObj['providerMessageId']
      : null;
  const nextRetryAt =
    typeof payloadObj['nextRetryAt'] === 'string' ? payloadObj['nextRetryAt'] : null;
  const rawError =
    typeof payloadObj['lastError'] === 'string'
      ? payloadObj['lastError']
      : outboxEvent.error || null;

  let status: EmailDeliveryStatus = 'PENDING';
  if (isCurrentlyProcessing) {
    status = 'PROCESSING';
  } else if (payloadEmailStatus === 'DELIVERED' || deliveredAt !== null) {
    status = 'DELIVERED';
  } else if (outboxEvent.status === 'completed' || payloadEmailStatus === 'ACCEPTED') {
    status = 'ACCEPTED';
  } else if (
    outboxEvent.status === 'permanent_failure' ||
    payloadEmailStatus === 'PERMANENT_FAILURE'
  ) {
    status = 'PERMANENT_FAILURE';
  } else if (
    outboxEvent.status === 'failed' ||
    payloadEmailStatus === 'FAILED' ||
    isStalled ||
    (outboxEvent.status === 'pending' && attempts > 0 && Boolean(rawError))
  ) {
    status = 'FAILED';
  } else {
    status = 'PENDING';
  }

  const canRetry = !isCurrentlyProcessing && status !== 'DELIVERED';
  const presentation = getOrderEmailStatusPresentation(status, isCurrentlyProcessing);
  const resolvedRecipient =
    (typeof payloadObj['customerEmail'] === 'string' && payloadObj['customerEmail'].trim()) ||
    recipientEmail;

  return {
    orderId,
    recipientEmail: resolvedRecipient,
    emailType: 'ORDER_CONFIRMATION',
    status,
    attempts,
    maxAttempts,
    lastAttemptedAt: lastAttemptedAtIso,
    lastError: status === 'ACCEPTED' || status === 'DELIVERED' ? null : sanitizeEmailError(rawError),
    providerMessageId,
    nextRetryAt: status === 'FAILED' ? nextRetryAt : null,
    deliveredAt,
    canRetry,
    customerMessage: presentation.customerMessage,
    showResendButton: presentation.showResendButton,
  };
}

/**
 * Strips internal/admin-only fields for public/customer-facing responses.
 */
export function toCustomerEmailDeliveryInfo(
  info: EmailDeliveryInfo,
): CustomerEmailDeliveryInfo {
  return {
    orderId: info.orderId,
    emailType: info.emailType,
    status: info.status,
    attempts: info.attempts,
    lastAttemptedAt: info.lastAttemptedAt,
    deliveredAt: info.deliveredAt,
    canRetry: info.canRetry,
    customerMessage: info.customerMessage,
    showResendButton: info.showResendButton,
  };
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly r2Client: S3Client | null = null;
  private readonly r2BucketName: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.r2BucketName =
      this.configService.get<string>('r2.bucketName') ||
      this.configService.get<string>('R2_BUCKET_NAME') ||
      'ecommerce-product-images';

    const r2AccountId =
      this.configService.get<string>('r2.accountId') ||
      this.configService.get<string>('R2_ACCOUNT_ID');
    const r2AccessKeyId =
      this.configService.get<string>('r2.accessKeyId') ||
      this.configService.get<string>('R2_ACCESS_KEY_ID');
    const r2SecretAccessKey =
      this.configService.get<string>('r2.secretAccessKey') ||
      this.configService.get<string>('R2_SECRET_ACCESS_KEY');

    if (
      r2AccountId &&
      r2AccessKeyId &&
      r2SecretAccessKey &&
      !r2AccessKeyId.startsWith('your-') &&
      !r2SecretAccessKey.startsWith('your-')
    ) {
      this.r2Client = new S3Client({
        region: 'auto',
        endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: r2AccessKeyId,
          secretAccessKey: r2SecretAccessKey,
        },
      });
    }
  }

  /**
   * Resolves a stored product media URL into an email-friendly public HTTPS URL.
   * For Cloudflare R2 objects proxied locally in dev, generates a 7-day presigned
   * HTTPS URL so external email clients (Gmail, Outlook, Apple Mail) can render images.
   */
  private async resolveEmailImageUrl(rawUrl?: string): Promise<string | undefined> {
    if (!rawUrl || typeof rawUrl !== 'string') return undefined;
    const trimmed = rawUrl.trim();
    if (!trimmed) return undefined;

    let r2Key = '';
    if (trimmed.includes('/api/v1/shop/media/')) {
      r2Key = trimmed.split('/api/v1/shop/media/')[1] || '';
    } else if (trimmed.includes('/shop/media/')) {
      r2Key = trimmed.split('/shop/media/')[1] || '';
    } else if (trimmed.includes('.r2.dev/')) {
      r2Key = trimmed.split('.r2.dev/')[1] || '';
    } else if (trimmed.includes('.r2.cloudflarestorage.com/')) {
      const afterHost = trimmed.split('.r2.cloudflarestorage.com/')[1]?.split('?')[0] || '';
      r2Key = afterHost.replace(/^ecommerce-product-images\//, '');
    }

    if (r2Key) {
      const cleanKey = r2Key.replace(/^\//, '').replace(/^ecommerce-product-images\//, '');
      const r2PublicDomain =
        this.configService.get<string>('r2.publicDomain') ||
        this.configService.get<string>('R2_PUBLIC_DOMAIN');

      if (
        r2PublicDomain &&
        !r2PublicDomain.includes('pub-ecommerce-product-images.r2.dev') &&
        !r2PublicDomain.includes('.r2.cloudflarestorage.com') &&
        !r2PublicDomain.includes('localhost') &&
        !r2PublicDomain.includes('127.0.0.1') &&
        !r2PublicDomain.startsWith('/')
      ) {
        const base = r2PublicDomain.startsWith('http')
          ? r2PublicDomain.replace(/\/$/, '')
          : `https://${r2PublicDomain.replace(/\/$/, '')}`;
        return `${base}/${cleanKey}`;
      }

      if (this.r2Client) {
        try {
          const command = new GetObjectCommand({
            Bucket: this.r2BucketName,
            Key: cleanKey,
          });
          return await getSignedUrl(this.r2Client, command, { expiresIn: 604800 });
        } catch (err: unknown) {
          this.logger.warn(
            `Failed to sign R2 image URL for key "${cleanKey}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return trimmed;
    }

    if (trimmed.startsWith('/')) {
      const frontendUrl = (this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001').replace(/\/$/, '');
      return `${frontendUrl}${trimmed}`;
    }

    return trimmed;
  }

  /**
   * Formats raw payment method ID into a clean display label.
   */
  private formatPaymentMethod(method: string): string {
    const norm = (method || '').trim().toLowerCase();
    const map: Record<string, string> = {
      wire_bank_transfer: 'Wire Bank transfer',
      bank_transfer: 'Wire Bank transfer',
      apple_pay: 'Apple pay',
      cashapp: 'Cashapp',
      venmo: 'Venmo',
      chime: 'Chime',
      paypal: 'PayPal',
    };
    return map[norm] || method || 'Wire Bank transfer';
  }

  /**
   * Generates instructions based on selected manual payment method.
   */
  private getPaymentInstructions(method: string, orderNumber: string): string {
    const norm = (method || '').toLowerCase();
    if (norm.includes('bank') || norm.includes('wire')) {
      return `Please execute wire transfer to LiquidationPort Operations Escrow. Quote reference: ${orderNumber}. Once initiated, notify your dedicated accounts representative.`;
    }
    if (norm.includes('apple')) {
      return `Please complete your Apple Pay settlement using the payment request dispatched by our billing desk. Include reference: ${orderNumber}.`;
    }
    if (norm.includes('cashapp') || norm.includes('cash_app')) {
      return `Please submit your CashApp transfer quoting order reference ${orderNumber} in the payment note. Our settlement desk will confirm clearance promptly.`;
    }
    if (norm.includes('venmo')) {
      return `Please submit your Venmo transfer quoting order reference ${orderNumber} in the payment note. Our settlement desk will confirm clearance promptly.`;
    }
    if (norm.includes('chime')) {
      return `Please submit your Chime Pay Anyone transfer quoting order reference ${orderNumber} in the memo. Our settlement desk will confirm clearance promptly.`;
    }
    if (norm.includes('paypal')) {
      return `Please submit your PayPal transfer quoting order reference ${orderNumber}. Our settlement desk will confirm clearance promptly.`;
    }
    return `Payment must be settled manually outside the website. Please reference order ${orderNumber} in all communications.`;
  }

  private buildOrderEmailHtml(data: SendOrderConfirmationEmailDto): string {
    const orderNum = data.orderNumber || data.orderId;
    const displayPaymentMethod = this.formatPaymentMethod(data.paymentMethod);
    const paymentInstructions = this.getPaymentInstructions(data.paymentMethod, orderNum);
    const dateStr = data.orderDate || new Date().toUTCString();
    const subtotal = data.subtotal ?? (data.total - (data.shippingCost || 0) + (data.discount || 0));
    const shipping = data.shippingCost || 0;
    const discount = data.discount || 0;
    const tax = data.tax || 0;
    const taxName = data.taxName || 'Commercial Sales Tax';
    const total = data.total;

    const itemsRows = data.items
      .map(
        (item) => {
          const imgCell = item.imageUrl
            ? `<img src="${this.escapeHtml(item.imageUrl)}" alt="${this.escapeHtml(item.name)}" width="56" height="56" style="display: block; width: 56px; height: 56px; object-fit: cover; border-radius: 8px; border: 1px solid #e2e8f0; background-color: #f8fafc;" />`
            : `<div style="width: 56px; height: 56px; border-radius: 8px; border: 1px solid #e2e8f0; background-color: #f1f5f9; text-align: center; line-height: 56px; font-size: 10px; font-weight: 700; color: #94a3b8;">LOT</div>`;

          return `
        <tr style="border-bottom: 1px solid #e2e8f0;">
          <td style="padding: 12px 8px; width: 64px; vertical-align: middle;">
            ${imgCell}
          </td>
          <td style="padding: 12px 8px; font-size: 14px; color: #1e293b; vertical-align: middle;">
            <div style="font-weight: 600;">${this.escapeHtml(item.name)}</div>
            <div style="font-size: 12px; color: #64748b; font-family: monospace;">SKU: ${this.escapeHtml(item.sku)}</div>
          </td>
          <td style="padding: 12px 8px; font-size: 14px; color: #334155; text-align: center; vertical-align: middle;">${item.quantity}</td>
          <td style="padding: 12px 8px; font-size: 14px; color: #334155; text-align: right; vertical-align: middle;">$${Number(item.price).toFixed(2)}</td>
          <td style="padding: 12px 8px; font-size: 14px; font-weight: 600; color: #0f172a; text-align: right; vertical-align: middle;">$${(Number(item.price) * item.quantity).toFixed(2)}</td>
        </tr>`;
        },
      )
      .join('');

    return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Order Confirmation #${this.escapeHtml(orderNum)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; margin: 0; padding: 24px; color: #0f172a;">
  <div style="max-width: 640px; margin: 0 auto; background: #ffffff; border-radius: 16px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
    
    <!-- Header -->
    <div style="background-color: #0f172a; padding: 32px 24px; text-align: center; color: #ffffff;">
        <h1 style="margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.02em;">LIQUIDATIONPORT Order Confirmation</h1>
    </div>

    <!-- Status Banner -->
    <div style="background-color: #fef3c7; border-left: 4px solid #f59e0b; padding: 16px 20px; margin: 20px 24px 0;">
      <div style="font-size: 13px; font-weight: 700; color: #92400e; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 4px;">
        Payment Status: Awaiting Manual Payment
      </div>
      <div style="font-size: 13px; color: #78350f; line-height: 1.5;">
        This order has been placed into our wholesale reservation queue. <strong>Payment has not been received yet.</strong> Please follow the manual settlement instructions below.
      </div>
    </div>

    <!-- Body content -->
    <div style="padding: 24px;">
      
      <!-- Order Meta Summary -->
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 13px;">
        <tr>
          <td style="padding: 6px 0; color: #64748b;">Order Identifier:</td>
          <td style="padding: 6px 0; font-weight: 700; color: #0f172a; text-align: right; font-family: monospace;">${this.escapeHtml(orderNum)}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;">Order Date:</td>
          <td style="padding: 6px 0; font-weight: 600; color: #0f172a; text-align: right;">${this.escapeHtml(dateStr)}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;">Recipient / Buyer:</td>
          <td style="padding: 6px 0; font-weight: 600; color: #0f172a; text-align: right;">${this.escapeHtml(data.customerName || 'Customer')}</td>
        </tr>
        <tr>
          <td style="padding: 6px 0; color: #64748b;">Payment Method:</td>
          <td style="padding: 6px 0; font-weight: 700; color: #0f172a; text-align: right;">${this.escapeHtml(displayPaymentMethod)}</td>
        </tr>
        ${data.shippingAddress ? `
        <tr>
          <td style="padding: 6px 0; color: #64748b; vertical-align: top;">Delivery Address:</td>
          <td style="padding: 6px 0; font-weight: 600; color: #0f172a; text-align: right; max-width: 320px;">${this.escapeHtml(data.shippingAddress)}</td>
        </tr>` : ''}
      </table>

      <!-- Order Confirmation Badge / Receipt Graphic -->
      <div style="text-align: center; margin: 24px 0; padding: 20px; background-color: #f8fafc; border-radius: 12px; border: 1px dashed #cbd5e1;">
        <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin: 0 auto 10px;">
          <circle cx="12" cy="12" r="10"></circle>
          <path d="m9 12 2 2 4-4"></path>
        </svg>
        <div style="font-size: 15px; font-weight: 800; color: #0f172a;">ORDER RECORDED &amp; PERSISTED</div>
      </div>

      <!-- Items Table -->
      <h3 style="font-size: 15px; font-weight: 700; color: #0f172a; margin: 20px 0 12px; text-transform: uppercase; letter-spacing: 0.05em;">
        Ordered Lots &amp; Pallets
      </h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
        <thead>
          <tr style="border-bottom: 2px solid #cbd5e1; text-align: left; font-size: 12px; color: #64748b; text-transform: uppercase;">
            <th style="padding: 8px; width: 64px;">Image</th>
            <th style="padding: 8px;">Description</th>
            <th style="padding: 8px; text-align: center;">Qty</th>
            <th style="padding: 8px; text-align: right;">Unit Price</th>
            <th style="padding: 8px; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${itemsRows}
        </tbody>
      </table>

      <!-- Financial Totals -->
      <div style="background-color: #f8fafc; border-radius: 12px; padding: 16px 20px; margin-bottom: 24px;">
        <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
          <tr>
            <td style="padding: 4px 0; color: #64748b;">Subtotal:</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 600; color: #1e293b;">$${subtotal.toFixed(2)}</td>
          </tr>
          ${discount > 0 ? `
          <tr>
            <td style="padding: 4px 0; color: #16a34a;">Discount:</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 600; color: #16a34a;">-$${discount.toFixed(2)}</td>
          </tr>` : ''}
          <tr>
            <td style="padding: 4px 0; color: #64748b;">Freight / Shipping:</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 600; color: #1e293b;">${shipping.toFixed(2)}</td>
          </tr>
          ${tax > 0 ? `
          <tr>
            <td style="padding: 4px 0; color: #64748b;">${this.escapeHtml(taxName)}:</td>
            <td style="padding: 4px 0; text-align: right; font-weight: 600; color: #1e293b;">${tax.toFixed(2)}</td>
          </tr>` : ''}
          <tr style="border-top: 1px solid #cbd5e1;">
            <td style="padding: 10px 0 4px; font-size: 16px; font-weight: 800; color: #0f172a;">Final Total:</td>
            <td style="padding: 10px 0 4px; text-align: right; font-size: 18px; font-weight: 800; color: #0f172a;">$${total.toFixed(2)} USD</td>
          </tr>
        </table>
      </div>

      <!-- Payment Instructions Box -->
      <div style="background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 12px; padding: 18px; margin-bottom: 24px;">
        <h4 style="margin: 0 0 8px; font-size: 14px; font-weight: 700; color: #1e40af; text-transform: uppercase;">
          Manual Payment Instructions
        </h4>
        <p style="margin: 0; font-size: 13px; color: #1e3a8a; line-height: 1.5;">
          ${this.escapeHtml(paymentInstructions)}
        </p>
      </div>

      <!-- Delivery / Notes -->
      ${data.deliveryNotes ? `
      <div style="background-color: #f1f5f9; border-radius: 8px; padding: 12px 16px; margin-bottom: 24px; font-size: 12px; color: #475569;">
        <strong>Delivery Notes:</strong> ${this.escapeHtml(data.deliveryNotes)}
      </div>` : ''}

      <!-- Footer Info -->
      <p style="font-size: 12px; color: #64748b; line-height: 1.6; text-align: center; margin: 32px 0 0;">
        Questions about freight dispatch or wire confirmation?<br>
        Contact our wholesale support desk at <a href="mailto:support@liquidationport.com" style="color: #2563eb; text-decoration: none;">support@liquidationport.com</a>.<br>
        &copy; ${new Date().getFullYear()} LiquidationPort. All rights reserved.
      </p>

    </div>
  </div>
</body>
</html>`;
  }

  /**
   * Builds plain text fallback for the confirmation email.
   */
  private buildOrderEmailText(data: SendOrderConfirmationEmailDto): string {
    const orderNum = data.orderNumber || data.orderId;
    const paymentInstructions = this.getPaymentInstructions(data.paymentMethod, orderNum);

    const itemsText = data.items
      .map(
        (i) => `- ${i.name} (SKU: ${i.sku}) x ${i.quantity} @ $${Number(i.price).toFixed(2)} = $${(Number(i.price) * i.quantity).toFixed(2)}`,
      )
      .join('\n');

    return `
LIQUIDATIONPORT - OFFICIAL ORDER CONFIRMATION
===============================================
Order Number: ${orderNum}
Date: ${data.orderDate || new Date().toUTCString()}
Buyer: ${data.customerName || 'Customer'} (${data.customerEmail})
Payment Method: ${this.formatPaymentMethod(data.paymentMethod)}
Status: Awaiting Manual Payment (Payment NOT yet received)

ITEMS ORDERED:
${itemsText}

TOTALS:
Subtotal: ${(data.subtotal || data.total).toFixed(2)}
Freight Shipping: ${(data.shippingCost || 0).toFixed(2)}
Discount: ${(data.discount || 0).toFixed(2)}
${data.tax && data.tax > 0 ? `${data.taxName || 'Tax'}: ${data.tax.toFixed(2)}\n` : ''}TOTAL: ${data.total.toFixed(2)} USD

MANUAL PAYMENT INSTRUCTIONS:
${paymentInstructions}

Shipping Address:
${data.shippingAddress || 'Standard Commercial Freight Delivery'}

Please quote order number ${orderNum} in all correspondence.
Support: support@liquidationport.com
`;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Sends a POST request to Resend API with automatic retry on transient network/socket errors
   * (e.g., `fetch failed`, `ETIMEDOUT`, `ECONNRESET`) or HTTP 429/5xx responses.
   * Preserves the same Idempotency-Key across retry attempts so ambiguous timeouts never
   * cause duplicate emails at the provider.
   */
  private async postResendWithRetry(
    apiKey: string,
    payload: Record<string, unknown>,
    maxRetries = 2,
    idempotencyKey?: string,
  ): Promise<Response> {
    let attempt = 0;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }

    while (true) {
      try {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });

        if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
          attempt++;
          const delayMs = attempt * 600 + Math.floor(Math.random() * 200);
          this.logger.warn(
            `[Transient Email Notice] Resend returned HTTP ${response.status}. Retrying (Attempt ${attempt}/${maxRetries}) in ${delayMs}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        return response;
      } catch (err: unknown) {
        attempt++;
        if (attempt > maxRetries) {
          throw err;
        }
        const errMsg = redactSensitiveText(err instanceof Error ? err.message : String(err));
        const delayMs = attempt * 600 + Math.floor(Math.random() * 200);
        this.logger.warn(
          `[Transient Email Connectivity Notice] Resend fetch error (${errMsg}). Retrying (Attempt ${attempt}/${maxRetries}) in ${delayMs}ms...`,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Main dispatch method: Sends the confirmation email and logs outcome to database.
   * Never marks an email as DELIVERED merely because Resend returned HTTP 200 OK —
   * HTTP 200 OK transitions status to ACCEPTED until a provider webhook confirms delivery.
   */
  async sendOrderConfirmationEmail(
    data: SendOrderConfirmationEmailDto,
  ): Promise<EmailSendResult> {
    const emailTo = data.customerEmail?.trim();
    const maskedRecipient = maskEmail(emailTo);

    if (!emailTo || !emailTo.includes('@')) {
      this.logger.warn(
        `Skipping order confirmation email for order ${data.orderId}: invalid recipient email (${maskedRecipient})`,
      );
      return {
        success: false,
        status: 'PERMANENT_FAILURE',
        retryable: false,
        error: 'Invalid recipient email address',
        sanitizedError: 'Invalid recipient email address.',
      };
    }

    const orderNum = data.orderNumber || data.orderId;
    const subject = `Order Confirmation #${orderNum} - LiquidationPort`;
    const idempotencyKey =
      data.idempotencyKey ||
      buildEmailIdempotencyKey(data.orderId, { retryGeneration: 0 }).key;
    const maxInMemoryRetries =
      typeof data.maxInMemoryRetries === 'number' ? data.maxInMemoryRetries : 2;

    const resolvedItems = await Promise.all(
      (data.items || []).map(async (item) => ({
        ...item,
        imageUrl: await this.resolveEmailImageUrl(item.imageUrl),
      })),
    );

    const enrichedData: SendOrderConfirmationEmailDto = {
      ...data,
      items: resolvedItems,
    };

    const html = this.buildOrderEmailHtml(enrichedData);
    const text = this.buildOrderEmailText(enrichedData);

    const resendApiKey = this.configService.get<string>('RESEND_API_KEY');
    const fromAddress =
      this.configService.get<string>('EMAIL_FROM') || 'LiquidationPort <orders@liquidationport.com>';

    let result: EmailSendResult = {
      success: false,
      status: 'FAILED',
      retryable: true,
      idempotencyKey,
    };

    // 1. Try sending via Resend API if configured
    if (resendApiKey) {
      try {
        const response = await this.postResendWithRetry(
          resendApiKey,
          {
            from: fromAddress,
            to: [emailTo],
            subject,
            html,
            text,
          },
          maxInMemoryRetries,
          idempotencyKey,
        );

        if (response.ok) {
          const resData = (await response.json()) as { id?: string };
          result = {
            success: true,
            status: 'ACCEPTED',
            retryable: false,
            messageId: resData.id,
            provider: 'resend',
            idempotencyKey,
          };
          this.logger.log(
            `Order confirmation email accepted by Resend for order ${orderNum} to ${maskedRecipient} (msgId: ${resData.id})`,
          );
        } else {
          const errorText = await response.text();
          const sandboxMatch = errorText.match(/own email address \(([^)\s]+@[^)\s]+)\)/i);
          const sandboxOwnerEmail =
            sandboxMatch?.[1]?.trim() || this.configService.get<string>('RESEND_TEST_EMAIL')?.trim();

          if (
            response.status === 403 &&
            errorText.includes('You can only send testing emails to your own email address') &&
            sandboxOwnerEmail &&
            sandboxOwnerEmail.toLowerCase() !== emailTo.toLowerCase()
          ) {
            const maskedSandboxOwner = maskEmail(sandboxOwnerEmail);
            this.logger.warn(
              `Resend sandbox restriction for order ${orderNum}: unverified domain cannot send directly to ${maskedRecipient}. Rerouting test email to sandbox owner ${maskedSandboxOwner}.`,
            );

            const sandboxIdempotencyKey = `${idempotencyKey}-sandbox`;
            const retryResponse = await this.postResendWithRetry(
              resendApiKey,
              {
                from: fromAddress,
                to: [sandboxOwnerEmail],
                subject: `${subject} (Sandbox Copy for ${emailTo})`,
                html,
                text,
              },
              maxInMemoryRetries,
              sandboxIdempotencyKey,
            );

            if (retryResponse.ok) {
              const retryData = (await retryResponse.json()) as { id?: string };
              result = {
                success: true,
                status: 'ACCEPTED',
                retryable: false,
                messageId: retryData.id,
                provider: 'resend_sandbox',
                idempotencyKey: sandboxIdempotencyKey,
              };
              this.logger.log(
                `Order confirmation email accepted via Resend Sandbox for order ${orderNum} to ${maskedSandboxOwner} (intended recipient: ${maskedRecipient}, msgId: ${retryData.id})`,
              );
            } else {
              const retryErrorText = await retryResponse.text();
              const classification = classifyEmailError(retryResponse.status, retryErrorText);
              result = {
                success: false,
                status: classification.status,
                retryable: classification.retryable,
                error: redactSensitiveText(retryErrorText),
                sanitizedError: classification.sanitizedError,
                provider: 'resend',
                ambiguousTimeout: classification.ambiguousTimeout,
                idempotencyKey: sandboxIdempotencyKey,
              };
              this.logger.error(
                `Resend API sandbox retry failed for order ${orderNum}: ${redactSensitiveText(retryErrorText)}`,
              );
            }
          } else {
            const classification = classifyEmailError(response.status, errorText);
            result = {
              success: false,
              status: classification.status,
              retryable: classification.retryable,
              error: redactSensitiveText(errorText),
              sanitizedError: classification.sanitizedError,
              provider: 'resend',
              ambiguousTimeout: classification.ambiguousTimeout,
              idempotencyKey,
            };
            this.logger.error(
              `Resend API returned HTTP ${response.status} for order ${orderNum}: ${redactSensitiveText(errorText)}`,
            );
          }
        }
      } catch (sendErr: unknown) {
        const errMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
        const classification = classifyEmailError(null, errMsg);
        result = {
          success: false,
          status: classification.status,
          retryable: classification.retryable,
          error: redactSensitiveText(errMsg),
          sanitizedError: classification.sanitizedError,
          provider: 'resend',
          ambiguousTimeout: classification.ambiguousTimeout,
          idempotencyKey,
        };
        this.logger.error(
          `Failed to send email via Resend for order ${orderNum}: ${redactSensitiveText(errMsg)}`,
        );
      }
    } else {
      // 2. Structured developer / mock delivery with full logging and audit trail
      this.logger.log(
        `[Order Confirmation Email] No external RESEND_API_KEY configured. Email rendered & accepted by mock provider for order ${orderNum} to ${maskedRecipient}`,
      );
      result = {
        success: true,
        status: 'ACCEPTED',
        retryable: false,
        messageId: `mock-email-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        provider: 'mock_provider',
        idempotencyKey,
      };
    }

    // 3. Persist notification log entry for observability
    try {
      await this.prisma.notificationLog.create({
        data: {
          notificationId: data.notificationId || null,
          channel: 'email',
          status: result.success ? 'sent' : 'failed',
          error: result.sanitizedError
            ? result.sanitizedError.slice(0, 500)
            : result.error
              ? result.error.slice(0, 500)
              : null,
          sentAt: new Date(),
        },
      });
    } catch (logErr: unknown) {
      this.logger.warn(
        `Failed to persist notificationLog for order ${orderNum}: ${logErr instanceof Error ? logErr.message : String(logErr)}`,
      );
    }

    return result;
  }
}
