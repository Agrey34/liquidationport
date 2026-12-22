export type OrderStatus =
  | 'pending'
  | 'paid'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'return_requested'
  | 'refunded';

export type PaymentStatus = 'pending' | 'paid' | 'unpaid' | 'refunded' | 'failed';

export type EmailDeliveryStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'ACCEPTED'
  | 'DELIVERED'
  | 'FAILED'
  | 'PERMANENT_FAILURE';

export interface AdminEmailDeliveryInfo {
  orderId: string;
  recipientEmail: string;
  emailType: 'ORDER_CONFIRMATION';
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

export interface OrderItem {
  id: string;
  name: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  imageColor: string;
}

export interface OrderActivity {
  action: string;
  status: OrderStatus | 'payment';
  timestamp: string;
  actor: string;
  note?: string;
}

export interface AppOrder {
  /** Internal UUID — used for all admin API routes. */
  id: string;
  /** Customer-facing short reference, e.g. LP-7K4M9Q2D. */
  orderNumber: string;
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  shippingAddress: string;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentMethod: string;
  createdAt: string;
  updatedAt: string;
  items: OrderItem[];
  subtotal: number;
  shipping: number;
  tax: number;
  total: number;
  trackingNumber?: string;
  activity: OrderActivity[];
  emailDelivery?: AdminEmailDeliveryInfo;
}

export type SortKey = 'id' | 'createdAt' | 'customerName' | 'total' | 'status' | 'paymentStatus';
export type SortDir = 'asc' | 'desc';
export type TabFilter = 'all' | 'pending' | 'processing' | 'shipped' | 'delivered' | 'cancelled' | 'attention';
