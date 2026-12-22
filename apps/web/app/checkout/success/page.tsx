'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Check,
  Mail,
  Home,
  ShoppingBag,
  FileText,
  RefreshCw,
  AlertTriangle,
  Clock,
  CheckCircle2,
} from 'lucide-react';
import { apiFetch } from '../../../lib/api';
import { formatDateTime } from '../../../lib/utils/timezone';
import { formatUSD } from '../../../lib/utils/currency';

type EmailDeliveryStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'ACCEPTED'
  | 'DELIVERED'
  | 'FAILED'
  | 'PERMANENT_FAILURE';

interface CustomerEmailDeliveryInfo {
  orderId: string;
  emailType: 'ORDER_CONFIRMATION';
  status: EmailDeliveryStatus;
  attempts: number;
  lastAttemptedAt: string | null;
  deliveredAt: string | null;
  canRetry: boolean;
  customerMessage: string;
  showResendButton: boolean;
}

interface OrderItem {
  id: string;
  name: string;
  sku: string;
  quantity: number;
  price: number;
}

interface PublicOrderDetails {
  id: string;
  orderNumber: string;
  customerEmail: string;
  customerName?: string;
  shippingAddress?: string;
  shippingMethodName?: string;
  shippingCost?: number;
  subtotal?: number;
  discount?: number;
  tax?: number;
  taxName?: string;
  taxRate?: number;
  currency?: string;
  total: number;
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  orderDate: string;
  deliveryNotes?: string;
  emailDelivery?: CustomerEmailDeliveryInfo;
  items?: OrderItem[];
}

interface ResendConfirmationResponse {
  success: boolean;
  message: string;
  emailDelivery: CustomerEmailDeliveryInfo;
}

interface SessionStoredOrderItem {
  id?: string;
  title?: string;
  name?: string;
  sku?: string;
  qty?: number;
  quantity?: number;
  price?: number;
}

interface SessionStoredOrder {
  rawOrderId?: string;
  orderId?: string;
  orderNumber?: string;
  email?: string;
  recipientName?: string;
  shippingAddress?: string;
  shippingMethod?: string;
  shippingCost?: number;
  subtotal?: number;
  discount?: number;
  tax?: number;
  taxName?: string;
  currency?: string;
  total?: number;
  paymentMethod?: string;
  orderDate?: string;
  deliveryNotes?: string;
  items?: SessionStoredOrderItem[];
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  paypal: 'PayPal',
  wire_bank_transfer: 'Wire Bank transfer',
  bank_transfer: 'Wire Bank transfer',
  apple_pay: 'Apple pay',
  cashapp: 'Cashapp',
  venmo: 'Venmo',
  chime: 'Chime',
};

function formatPaymentMethodLabel(raw?: string): string {
  if (!raw) return 'Wire Bank transfer';
  const key = raw.trim().toLowerCase();
  return PAYMENT_METHOD_LABELS[key] || raw;
}

function getEmailStatusBannerConfig(status: EmailDeliveryStatus): {
  message: string;
  showResend: boolean;
  tone: 'delivered' | 'processing' | 'failed';
} {
  switch (status) {
    case 'DELIVERED':
      return {
        message: 'Your order confirmation email has been delivered.',
        showResend: false,
        tone: 'delivered',
      };
    case 'PENDING':
    case 'PROCESSING':
    case 'ACCEPTED':
      return {
        message:
          'Your order has been confirmed. Your confirmation email is being processed.',
        showResend: false,
        tone: 'processing',
      };
    case 'FAILED':
    case 'PERMANENT_FAILURE':
    default:
      return {
        message:
          "Your order was successfully recorded, but we couldn't send your confirmation email.",
        showResend: true,
        tone: 'failed',
      };
  }
}

export default function CheckoutSuccessPage() {
  const [order, setOrder] = useState<PublicOrderDetails | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  // Internal UUID used for API calls; never shown to the customer
  const [orderId, setOrderId] = useState<string>('');
  // Customer-facing short reference (LP-XXXXXXXX)
  const [orderNumber, setOrderNumber] = useState<string>('');
  const [customerEmail, setCustomerEmail] = useState<string>('');
  const [emailStatus, setEmailStatus] = useState<EmailDeliveryStatus>('PENDING');
  const [isResending, setIsResending] = useState<boolean>(false);
  const [resendFeedback, setResendFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const refreshEmailStatus = useCallback(
    async (targetOrderId: string, verifiedEmail?: string) => {
      if (!targetOrderId || targetOrderId === 'N/A') return;
      try {
        const emailQuery = verifiedEmail
          ? `?email=${encodeURIComponent(verifiedEmail)}`
          : '';
        const res = await apiFetch<CustomerEmailDeliveryInfo>(
          `/orders/${encodeURIComponent(targetOrderId)}/email-status${emailQuery}`,
        );
        const raw = res as unknown as { data?: CustomerEmailDeliveryInfo };
        const info: CustomerEmailDeliveryInfo =
          raw?.data || (res as unknown as CustomerEmailDeliveryInfo);
        if (info && info.status) {
          setEmailStatus(info.status);
          setOrder((prev) => (prev ? { ...prev, emailDelivery: info } : prev));
        }
      } catch {
        // Non-blocking status poll
      }
    },
    [],
  );

  useEffect(() => {
    let isMounted = true;

    async function loadOrder() {
      if (typeof window === 'undefined') return;

      const params = new URLSearchParams(window.location.search);
      const paramOrderId = params.get('orderId');
      const paramEmail = params.get('email');

      if (paramOrderId) setOrderId(paramOrderId);
      if (paramEmail) setCustomerEmail(decodeURIComponent(paramEmail));

      let resolvedEmail = paramEmail ? decodeURIComponent(paramEmail) : '';

      // 1. Check local session storage for instant snappy render
      try {
        const stored = sessionStorage.getItem('last_order');
        if (stored) {
          const parsed = JSON.parse(stored) as SessionStoredOrder;
          if (
            parsed &&
            (!paramOrderId ||
              parsed.orderId === paramOrderId ||
              parsed.rawOrderId === paramOrderId)
          ) {
            setOrder({
              id: parsed.rawOrderId || parsed.orderId || 'N/A',
              orderNumber: parsed.orderNumber || '',
              customerEmail: parsed.email || 'Customer',
              customerName: parsed.recipientName,
              shippingAddress: parsed.shippingAddress,
              shippingMethodName: parsed.shippingMethod,
              shippingCost: parsed.shippingCost,
              subtotal: parsed.subtotal,
              discount: parsed.discount,
              tax: parsed.tax,
              taxName: parsed.taxName,
              currency: parsed.currency || 'USD',
              total: parsed.total ?? 0,
              status: 'pending',
              paymentMethod: formatPaymentMethodLabel(parsed.paymentMethod),
              paymentStatus: 'pending',
              orderDate: parsed.orderDate || new Date().toISOString(),
              deliveryNotes: parsed.deliveryNotes,
              items: (parsed.items || []).map((it, idx) => ({
                id: it.id || `item-${idx + 1}`,
                name: it.title || it.name || 'Wholesale Lot',
                sku: it.sku || (it.id ? it.id.slice(0, 8) : `LOT-${idx + 1}`),
                quantity: it.qty || it.quantity || 1,
                price: it.price || 0,
              })),
            });
            if (parsed.email) {
              setCustomerEmail(parsed.email);
              if (!resolvedEmail) resolvedEmail = parsed.email;
            }
            if (parsed.rawOrderId || parsed.orderId) {
              setOrderId(parsed.rawOrderId || parsed.orderId || '');
            }
            if (parsed.orderNumber) setOrderNumber(parsed.orderNumber);
          }
        }
      } catch (storageErr: unknown) {
        console.warn('[CheckoutSuccess] Local storage read error:', storageErr);
      }

      // 2. Fetch authoritative database order via public verification endpoint
      if (paramOrderId) {
        try {
          const emailQuery = resolvedEmail
            ? `?email=${encodeURIComponent(resolvedEmail)}`
            : '';
          const res = await apiFetch<PublicOrderDetails>(
            `/orders/${encodeURIComponent(paramOrderId)}/public${emailQuery}`,
          );
          const raw = res as unknown as { data?: PublicOrderDetails };
          const data: PublicOrderDetails =
            raw?.data || (res as unknown as PublicOrderDetails);

          if (isMounted && data && data.id) {
            setOrder(data);
            setOrderId(data.id);
            if (data.orderNumber) setOrderNumber(data.orderNumber);
            if (data.customerEmail) setCustomerEmail(data.customerEmail);
            if (data.emailDelivery?.status) {
              setEmailStatus(data.emailDelivery.status);
            }
          }
        } catch (apiErr: unknown) {
          console.warn('[CheckoutSuccess] Authoritative order fetch note:', apiErr);
        }
      }

      if (isMounted) setLoading(false);
    }

    loadOrder();

    return () => {
      isMounted = false;
    };
  }, []);

  // Poll email delivery status briefly while PENDING or PROCESSING
  useEffect(() => {
    const targetOrderId = order?.id || orderId;
    if (!targetOrderId || targetOrderId === 'N/A') return;
    if (emailStatus !== 'PENDING' && emailStatus !== 'PROCESSING') return;

    let attempts = 0;
    const interval = setInterval(() => {
      attempts += 1;
      if (attempts > 6) {
        clearInterval(interval);
        return;
      }
      refreshEmailStatus(targetOrderId, customerEmail);
    }, 4000);

    return () => clearInterval(interval);
  }, [order?.id, orderId, customerEmail, emailStatus, refreshEmailStatus]);

  const handleResendConfirmationEmail = async () => {
    const targetOrderId = order?.id || orderId;
    if (!targetOrderId || targetOrderId === 'N/A' || isResending) return;

    setIsResending(true);
    setResendFeedback(null);

    try {
      const res = await apiFetch<ResendConfirmationResponse>(
        `/orders/${encodeURIComponent(targetOrderId)}/resend-confirmation`,
        {
          method: 'POST',
          body: JSON.stringify(
            customerEmail && customerEmail.includes('@')
              ? { email: customerEmail }
              : {},
          ),
        },
      );
      const raw = res as unknown as { data?: ResendConfirmationResponse };
      const payload: ResendConfirmationResponse =
        raw?.data || (res as unknown as ResendConfirmationResponse);

      if (payload?.emailDelivery?.status) {
        setEmailStatus(payload.emailDelivery.status);
        setOrder((prev) =>
          prev ? { ...prev, emailDelivery: payload.emailDelivery } : prev,
        );
      } else {
        await refreshEmailStatus(targetOrderId, customerEmail);
      }

      if (payload?.success) {
        setResendFeedback({
          type: 'success',
          text:
            payload.message ||
            'Your confirmation email has been resent successfully.',
        });
      } else {
        setResendFeedback({
          type: 'error',
          text:
            payload?.message ||
            "We couldn't send your confirmation email right now. Please try again shortly.",
        });
      }
    } catch {
      setResendFeedback({
        type: 'error',
        text: "We couldn't process your resend request right now. Please wait a moment and try again.",
      });
      await refreshEmailStatus(targetOrderId, customerEmail);
    } finally {
      setIsResending(false);
    }
  };

  const total = order?.total ?? 0;
  const paymentMethod = formatPaymentMethodLabel(order?.paymentMethod);
  const bannerConfig = getEmailStatusBannerConfig(emailStatus);
  const canShowResendButton =
    bannerConfig.showResend &&
    emailStatus !== 'PROCESSING' &&
    Boolean(order?.id || orderId);

  const orderDateDisplay = formatDateTime(order?.orderDate, { context: 'customer', showTimezone: true });

  if (loading && !order) {
    return (
      <div className="min-h-screen bg-neutral-100/60 py-12 px-4 sm:px-6 lg:px-8 flex items-center justify-center">
        <div className="w-full max-w-md bg-white rounded-3xl border border-neutral-200/90 shadow-sm p-8 text-center space-y-4">
          <div className="w-12 h-12 border-3 border-neutral-200 border-t-neutral-900 rounded-full animate-spin mx-auto" />
          <h2 className="text-lg font-bold text-neutral-900">Loading Order Confirmation...</h2>
          <p className="text-sm text-neutral-500">Retrieving your verified receipt from the secure ledger.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-neutral-100/60 py-12 px-4 sm:px-6 lg:px-8 flex items-center justify-center">
      {/* ── Main Confirmation Card ── */}
      <div className="w-full max-w-2xl bg-white rounded-3xl border border-neutral-200/90 shadow-sm p-6 sm:p-10 animate-in fade-in duration-300">
        
        {/* Big Success Checkmark Badge */}
        <div className="text-center pt-4 pb-2">
          <div className="w-20 h-20 bg-emerald-100/90 text-emerald-600 rounded-full flex items-center justify-center mx-auto mb-5 shadow-xs border border-emerald-200/60">
            <Check className="w-10 h-10 stroke-[2.75]" />
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-neutral-900 tracking-tight">
            Thank You for Your Order!
          </h1>
          <p className="text-sm text-neutral-500 mt-1">
            Your order has been recorded and safely persisted in our system.
          </p>
        </div>

        {/* Details Summary Card */}
        <div className="bg-neutral-50/80 border border-neutral-200/80 rounded-2xl p-5 sm:p-6 space-y-3.5 mt-4">
          <div className="flex justify-between items-center text-sm">
            <span className="text-neutral-500 font-medium">Order Number</span>
            <span className="font-bold text-neutral-900 font-mono select-all">
              {orderNumber || 'Processing...'}
            </span>
          </div>
          <div className="flex justify-between items-center text-sm">
            <span className="text-neutral-500 font-medium">Payment Method</span>
            <span className="font-bold text-neutral-900">{paymentMethod}</span>
          </div>
          {order?.subtotal !== undefined && (
            <div className="flex justify-between items-center text-sm">
              <span className="text-neutral-500 font-medium">Lots Subtotal</span>
              <span className="font-semibold text-neutral-900">
                {formatUSD(order.subtotal)}
              </span>
            </div>
          )}
          {order?.shippingCost !== undefined && (
            <div className="flex justify-between items-center text-sm">
              <span className="text-neutral-500 font-medium">Freight Shipping</span>
              <span className="font-semibold text-neutral-900">
                {formatUSD(order.shippingCost)}
              </span>
            </div>
          )}
          {order?.tax !== undefined && (
            <div className="flex justify-between items-center text-sm">
              <span className="text-neutral-500 font-medium">{order.taxName || 'Commercial Sales Tax'}</span>
              <span className="font-semibold text-neutral-900">
                {formatUSD(order.tax)}
              </span>
            </div>
          )}
          <div className="flex justify-between items-center text-sm pt-2 border-t border-neutral-200/80">
            <span className="text-neutral-900 font-bold">Grand Total</span>
            <span className="font-black text-neutral-900 text-base">
              {formatUSD(total)}
            </span>
          </div>
          <div className="flex justify-between items-center text-sm">
            <span className="text-neutral-500 font-medium">Order Date</span>
            <span className="font-bold text-neutral-900">{orderDateDisplay}</span>
          </div>
        </div>

        {/* Dynamic Email Confirmation Status Notice */}
        <div
          className={`mt-4 p-4 rounded-2xl border flex flex-col gap-3 text-xs ${
            bannerConfig.tone === 'delivered'
              ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
              : bannerConfig.tone === 'failed'
                ? 'bg-amber-50/80 border-amber-200 text-amber-950'
                : 'bg-blue-50/70 border-blue-100 text-blue-900'
          }`}
        >
          <div className="flex items-start gap-3.5">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border ${
                bannerConfig.tone === 'delivered'
                  ? 'bg-emerald-100/90 text-emerald-600 border-emerald-200/60'
                  : bannerConfig.tone === 'failed'
                    ? 'bg-amber-100/90 text-amber-700 border-amber-200/60'
                    : 'bg-blue-100/90 text-blue-600 border-blue-200/60'
              }`}
            >
              {bannerConfig.tone === 'delivered' ? (
                <CheckCircle2 className="w-4.5 h-4.5 stroke-[1.8]" />
              ) : bannerConfig.tone === 'failed' ? (
                <AlertTriangle className="w-4.5 h-4.5 stroke-[1.8]" />
              ) : (
                <Clock className="w-4.5 h-4.5 stroke-[1.8]" />
              )}
            </div>
            <div className="flex-1 space-y-1">
              <p className="font-semibold text-sm leading-snug">
                {bannerConfig.message}
              </p>
              {customerEmail && (
                <p className="font-medium opacity-85 flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Recipient:{' '}
                    <strong className="font-semibold">{customerEmail}</strong>
                  </span>
                </p>
              )}
            </div>
          </div>

          {canShowResendButton && (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-amber-200/60">
              <span className="text-[11px] text-amber-800">
                You can request another confirmation email below.
              </span>
              <button
                type="button"
                onClick={handleResendConfirmationEmail}
                disabled={isResending}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-neutral-900 hover:bg-neutral-800 disabled:opacity-60 disabled:cursor-not-allowed text-white font-bold text-xs transition-all shadow-xs"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isResending ? 'animate-spin' : ''}`}
                />
                {isResending ? 'Sending...' : 'Resend Confirmation Email'}
              </button>
            </div>
          )}

          {resendFeedback && (
            <div
              className={`px-3 py-2 rounded-xl text-xs font-semibold ${
                resendFeedback.type === 'success'
                  ? 'bg-emerald-100/80 text-emerald-900 border border-emerald-200'
                  : 'bg-rose-100/80 text-rose-900 border border-rose-200'
              }`}
            >
              {resendFeedback.text}
            </div>
          )}
        </div>

        {/* Itemized Order Snapshot */}
        {order?.items && order.items.length > 0 && (
          <div className="mt-6 border-t border-neutral-200 pt-5">
            <h4 className="text-xs font-bold text-neutral-500 uppercase tracking-wider mb-3 flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-neutral-400" /> Ordered Items ({order.items.length})
            </h4>
            <div className="space-y-2 max-h-52 overflow-y-auto pr-1.5 custom-scrollbar overscroll-contain">
              {order.items.map((it) => (
                <div
                  key={it.id || it.sku}
                  className="flex justify-between items-center text-xs p-2.5 bg-neutral-50/60 rounded-xl border border-neutral-100"
                >
                  <div className="min-w-0 pr-2">
                    <p className="font-bold text-neutral-900 truncate">{it.name}</p>
                    <p className="text-[10px] text-neutral-400 font-mono mt-0.5">SKU: {it.sku} &bull; Qty: {it.quantity}</p>
                  </div>
                  <div className="font-bold text-neutral-900 shrink-0">
                    ${(Number(it.price) * it.quantity).toFixed(2)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="mt-6 pt-6 border-t border-neutral-100 grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Link
            href="/products"
            className="w-full py-4 bg-[#0f172a] hover:bg-[#1e293b] text-white font-bold text-sm rounded-xl shadow-lg hover:shadow-xl transition-all flex items-center justify-center gap-2"
          >
            <ShoppingBag className="w-4 h-4" /> Continue Shopping
          </Link>
          <Link
            href="/"
            className="w-full py-4 bg-neutral-100 hover:bg-neutral-200 text-neutral-800 font-bold text-sm rounded-xl transition-all flex items-center justify-center gap-2"
          >
            <Home className="w-4 h-4" /> Back to Home
          </Link>
        </div>

      </div>
    </div>
  );
}
