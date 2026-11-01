'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { apiFetch } from '../../../../lib/api';
import {
  Truck,
  Zap,
  MapPin,
  Plus,
  Edit2,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Percent,
  DollarSign,
  RefreshCw,
  Eye,
  Sliders,
} from 'lucide-react';

export type ShippingPricingType = 'fixed' | 'percentage';

export interface AdminShippingMethod {
  id: string;
  code: string;
  name: string;
  description: string | null;
  badge: string | null;
  estimatedTransit: string | null;
  pricingType: ShippingPricingType;
  rate: number;
  minCharge: number | null;
  maxCharge: number | null;
  isActive: boolean;
  sortOrder: number;
  orderCount?: number;
}

interface FormState {
  id?: string;
  code: string;
  name: string;
  badge: string;
  description: string;
  estimatedTransit: string;
  pricingType: ShippingPricingType;
  rate: string;
  minCharge: string;
  maxCharge: string;
  isActive: boolean;
  sortOrder: string;
}

const INITIAL_FORM: FormState = {
  code: '',
  name: '',
  badge: '',
  description: '',
  estimatedTransit: '3–5 Business Days',
  pricingType: 'fixed',
  rate: '150.00',
  minCharge: '',
  maxCharge: '',
  isActive: true,
  sortOrder: '0',
};

/** Mirrors backend MAX_SHIPPING_PERCENTAGE */
const MAX_PERCENTAGE_RATE = 100;

function getMethodVisual(method: AdminShippingMethod, index: number) {
  const code = (method.code || '').toLowerCase();
  const name = (method.name || '').toLowerCase();

  if (code.includes('pickup') || name.includes('pickup') || code.includes('dock') || name.includes('terminal')) {
    return {
      icon: MapPin,
      bgColor: 'bg-[#eff6ff]',
      textColor: 'text-[#2563eb]',
    };
  }

  if (code.includes('priority') || name.includes('priority') || code.includes('express') || name.includes('guaranteed')) {
    return {
      icon: Zap,
      bgColor: 'bg-[#ecfdf5]',
      textColor: 'text-[#059669]',
    };
  }

  if (code.includes('standard') || name.includes('standard') || code.includes('ltl') || name.includes('freight')) {
    return {
      icon: Truck,
      bgColor: 'bg-[#f3f0ff]',
      textColor: 'text-[#6b21a8]',
    };
  }

  const fallbacks = [
    { icon: Truck, bgColor: 'bg-[#f3f0ff]', textColor: 'text-[#6b21a8]' },
    { icon: Zap, bgColor: 'bg-[#ecfdf5]', textColor: 'text-[#059669]' },
    { icon: MapPin, bgColor: 'bg-[#eff6ff]', textColor: 'text-[#2563eb]' },
  ];
  return fallbacks[index % fallbacks.length];
}

export function ShippingSettings() {
  const [methods, setMethods] = useState<AdminShippingMethod[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Modal / Drawer state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [formState, setFormState] = useState<FormState>(INITIAL_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Delete modal state
  const [deleteTarget, setDeleteTarget] = useState<AdminShippingMethod | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Preview subtotal used inside create/edit modal
  const simulatedSubtotal = 2000;

  const fetchMethods = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await apiFetch<AdminShippingMethod[]>('/shipping-methods/admin');
      setMethods(Array.isArray(res.data) ? res.data : []);
    } catch (err: unknown) {
      console.error('[ShippingSettings] Failed to load shipping methods:', err);
      setMethods([]);
      setError(
        err instanceof Error
          ? `Could not load shipping methods: ${err.message}`
          : 'Could not load shipping methods. Please refresh and try again.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMethods();
  }, [fetchMethods]);

  // Open modal to create
  const handleOpenCreate = () => {
    setIsEditing(false);
    setFormState({
      ...INITIAL_FORM,
      code: `freight_tier_${methods.length + 1}`,
      sortOrder: String(methods.length + 1),
    });
    setFormError(null);
    setIsModalOpen(true);
  };

  // Open modal to edit
  const handleOpenEdit = (method: AdminShippingMethod) => {
    setIsEditing(true);
    setFormState({
      id: method.id,
      code: method.code,
      name: method.name,
      badge: method.badge || '',
      description: method.description || '',
      estimatedTransit: method.estimatedTransit || '',
      pricingType: method.pricingType,
      rate: String(method.rate),
      minCharge: method.minCharge !== null ? String(method.minCharge) : '',
      maxCharge: method.maxCharge !== null ? String(method.maxCharge) : '',
      isActive: method.isActive,
      sortOrder: String(method.sortOrder),
    });
    setFormError(null);
    setIsModalOpen(true);
  };

  // Quick toggle active
  const handleToggleActive = async (method: AdminShippingMethod) => {
    try {
      const nextActive = !method.isActive;
      setMethods((prev) =>
        prev.map((m) => (m.id === method.id ? { ...m, isActive: nextActive } : m)),
      );
      await apiFetch(`/shipping-methods/${method.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: nextActive }),
      });
      setSuccessMessage(`Method "${method.name}" is now ${nextActive ? 'Active' : 'Disabled'}.`);
      setTimeout(() => setSuccessMessage(null), 3500);
    } catch (err: unknown) {
      console.error('[ShippingSettings] Toggle active error:', err);
      fetchMethods();
    }
  };

  // Save (Create or Update)
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const parsedRate = parseFloat(formState.rate);
    if (isNaN(parsedRate) || parsedRate < 0) {
      setFormError('Rate value must be a valid positive number.');
      return;
    }

    const isPercentage = formState.pricingType === 'percentage';
    if (isPercentage && parsedRate > MAX_PERCENTAGE_RATE) {
      setFormError(`Percentage rate cannot exceed ${MAX_PERCENTAGE_RATE}%.`);
      return;
    }

    // Floor / ceiling only apply to percentage pricing; null clears any stored value
    const parsedMin = isPercentage && formState.minCharge.trim() ? parseFloat(formState.minCharge) : null;
    const parsedMax = isPercentage && formState.maxCharge.trim() ? parseFloat(formState.maxCharge) : null;
    if ((parsedMin !== null && (isNaN(parsedMin) || parsedMin < 0)) || (parsedMax !== null && (isNaN(parsedMax) || parsedMax < 0))) {
      setFormError('Minimum and maximum charges must be valid positive numbers.');
      return;
    }
    if (parsedMin !== null && parsedMax !== null && parsedMin > parsedMax) {
      setFormError('Minimum floor cannot be greater than the maximum ceiling.');
      return;
    }

    if (!formState.name.trim()) {
      setFormError('Method name is required.');
      return;
    }

    if (!formState.code.trim()) {
      setFormError('Code / identifier is required.');
      return;
    }

    const payload = {
      code: formState.code.trim().toLowerCase(),
      name: formState.name.trim(),
      badge: formState.badge.trim(),
      description: formState.description.trim(),
      estimatedTransit: formState.estimatedTransit.trim(),
      pricingType: formState.pricingType,
      rate: Math.round(parsedRate * 100) / 100,
      minCharge: parsedMin !== null ? Math.round(parsedMin * 100) / 100 : null,
      maxCharge: parsedMax !== null ? Math.round(parsedMax * 100) / 100 : null,
      isActive: formState.isActive,
      sortOrder: parseInt(formState.sortOrder, 10) || 0,
    };

    try {
      setIsSubmitting(true);
      if (isEditing && formState.id) {
        // `code` is immutable after creation (UpdateShippingMethodDto rejects it)
        const updatePayload = {
          name: payload.name,
          badge: payload.badge,
          description: payload.description,
          estimatedTransit: payload.estimatedTransit,
          pricingType: payload.pricingType,
          rate: payload.rate,
          minCharge: payload.minCharge,
          maxCharge: payload.maxCharge,
          isActive: payload.isActive,
          sortOrder: payload.sortOrder,
        };
        await apiFetch(`/shipping-methods/${formState.id}`, {
          method: 'PATCH',
          body: JSON.stringify(updatePayload),
        });
        setSuccessMessage(`Shipping method "${payload.name}" updated successfully!`);
      } else {
        await apiFetch('/shipping-methods', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setSuccessMessage(`New shipping method "${payload.name}" created!`);
      }

      setIsModalOpen(false);
      await fetchMethods();
      setTimeout(() => setSuccessMessage(null), 4000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save shipping method.';
      setFormError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Delete / Deactivate action
  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;

    try {
      setIsDeleting(true);
      await apiFetch(`/shipping-methods/${deleteTarget.id}`, {
        method: 'DELETE',
      });
      setSuccessMessage(`Shipping method "${deleteTarget.name}" removed.`);
      setDeleteTarget(null);
      await fetchMethods();
      setTimeout(() => setSuccessMessage(null), 3500);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to remove shipping method.';
      setError(msg);
    } finally {
      setIsDeleting(false);
    }
  };

  // Dynamic preview calculation helper
  const calculateRateForSubtotal = (method: {
    pricingType: ShippingPricingType;
    rate: number;
    minCharge: number | null;
    maxCharge: number | null;
  }, subtotal: number): { cost: number; breakdown: string } => {
    if (method.pricingType === 'fixed') {
      return {
        cost: method.rate,
        breakdown: method.rate === 0 ? 'Free Delivery' : `$${method.rate.toFixed(2)} Fixed Fee`,
      };
    }
    const raw = (subtotal * method.rate) / 100;
    let final = raw;
    let note = `${method.rate}% of $${subtotal.toLocaleString()}`;

    if (method.minCharge !== null && final < method.minCharge) {
      final = method.minCharge;
      note += ` (Floor: $${method.minCharge.toFixed(2)})`;
    } else if (method.maxCharge !== null && final > method.maxCharge) {
      final = method.maxCharge;
      note += ` (Cap: $${method.maxCharge.toFixed(2)})`;
    }

    return {
      cost: Math.round(final * 100) / 100,
      breakdown: note,
    };
  };

  // Preview inside form modal
  const formPreviewRate = useMemo(() => {
    const rateNum = parseFloat(formState.rate) || 0;
    const minNum = formState.minCharge ? parseFloat(formState.minCharge) : null;
    const maxNum = formState.maxCharge ? parseFloat(formState.maxCharge) : null;
    return calculateRateForSubtotal(
      {
        pricingType: formState.pricingType,
        rate: rateNum,
        minCharge: minNum,
        maxCharge: maxNum,
      },
      simulatedSubtotal,
    );
  }, [formState.pricingType, formState.rate, formState.minCharge, formState.maxCharge, simulatedSubtotal]);

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 bg-white border border-slate-100 rounded-2xl p-6 shadow-xs">
        <div>
          <h3 className="text-xl font-bold text-neutral-900 tracking-tight">Freight Shipping Methods</h3>
          <p className="text-sm text-neutral-400 mt-0.5">
            Manage your store shipping tiers, flat rates, and percentage pricing.
          </p>
        </div>

        <div className="flex items-center gap-2.5 w-full sm:w-auto">
          <button
            onClick={fetchMethods}
            disabled={loading}
            className="p-2.5 bg-neutral-100 hover:bg-neutral-200 text-neutral-600 rounded-xl transition-colors cursor-pointer"
            title="Refresh list"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={handleOpenCreate}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-2 px-4.5 py-2.5 bg-[#1e1040] hover:bg-[#2b1b59] text-white rounded-xl text-sm font-semibold shadow-xs transition-all cursor-pointer"
          >
            <Plus className="w-4 h-4" /> Add Shipping Method
          </button>
        </div>
      </div>

      {/* Notifications */}
      {successMessage && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm flex items-center gap-3 animate-in fade-in slide-in-from-top-2">
          <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
          <span className="font-medium">{successMessage}</span>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-sm flex items-center gap-3 animate-in fade-in slide-in-from-top-2">
          <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
          <span className="font-medium">{error}</span>
        </div>
      )}

      {/* Clean Shipping Methods Cards List */}
      <div className="space-y-3.5">
        {methods.map((method, index) => {
          const visual = getMethodVisual(method, index);
          const IconComponent = visual.icon;

          let priceDisplay = '';
          let typeSubtitle = '';

          if (method.pricingType === 'percentage') {
            priceDisplay = `${method.rate}%`;
            typeSubtitle = 'Percentage Rate';
          } else if (method.rate === 0) {
            priceDisplay = '$0.00';
            typeSubtitle = 'Free Delivery';
          } else {
            priceDisplay = `$${method.rate.toFixed(2)}`;
            typeSubtitle = 'Fixed Rate';
          }

          return (
            <div
              key={method.id}
              className={`bg-white rounded-2xl px-6 py-5 border border-slate-100 shadow-xs transition-all flex items-center justify-between gap-4 ${
                !method.isActive ? 'opacity-60 bg-neutral-50/50' : 'hover:border-slate-200/80 hover:shadow-sm'
              }`}
            >
              {/* Left Side: Icon + Title & Subtitle */}
              <div className="flex items-center gap-5 min-w-0">
                <div
                  className={`w-14 h-14 rounded-2xl flex items-center justify-center shrink-0 ${visual.bgColor} ${visual.textColor}`}
                >
                  <IconComponent className="w-7 h-7 stroke-[1.8]" />
                </div>
                <div className="min-w-0">
                  <h4 className="text-[16px] sm:text-[17px] font-bold text-neutral-900 tracking-tight truncate">
                    {method.name}
                  </h4>
                  <p className="text-sm text-neutral-400 font-normal mt-0.5 truncate">
                    {method.estimatedTransit || method.description || 'Standard Transit'}
                  </p>
                </div>
              </div>

              {/* Right Side: Price + Actions */}
              <div className="flex items-center gap-7 sm:gap-9 shrink-0">
                <div className="text-right">
                  <div className="text-[17px] sm:text-lg font-bold text-neutral-900 tracking-tight">
                    {priceDisplay}
                  </div>
                  <div className="text-xs text-neutral-400 font-medium mt-0.5">
                    {typeSubtitle}
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  {/* Toggle Switch */}
                  <button
                    type="button"
                    onClick={() => handleToggleActive(method)}
                    title={method.isActive ? 'Deactivate method' : 'Activate method'}
                    className={`w-11 h-6 rounded-full relative transition-colors cursor-pointer ${
                      method.isActive ? 'bg-[#1e1040]' : 'bg-neutral-200'
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow-xs transition-transform ${
                        method.isActive ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>

                  {/* Edit Button */}
                  <button
                    type="button"
                    onClick={() => handleOpenEdit(method)}
                    className="p-1.5 text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100 rounded-lg transition-colors cursor-pointer"
                    title="Edit method"
                  >
                    <Edit2 className="w-4 h-4 stroke-[1.8]" />
                  </button>

                  {/* Delete Button */}
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(method)}
                    className="p-1.5 text-neutral-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                    title="Delete method"
                  >
                    <Trash2 className="w-4 h-4 stroke-[1.8]" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {methods.length === 0 && !loading && (
          <div className="text-center py-12 bg-white rounded-2xl border border-slate-100 p-8 shadow-xs">
            <div className="w-12 h-12 rounded-2xl bg-purple-50 text-purple-600 flex items-center justify-center mx-auto mb-3">
              <Truck className="w-6 h-6" />
            </div>
            <h4 className="text-base font-bold text-neutral-900">No Shipping Methods Configured</h4>
            <p className="text-xs text-neutral-400 mt-1 max-w-sm mx-auto">
              Click &quot;Add Shipping Method&quot; above to create your first delivery tier.
            </p>
          </div>
        )}
      </div>

      {/* ── CREATE / EDIT MODAL ──────────────────────────────────────────────── */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/60 backdrop-blur-xs animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl max-w-xl w-full max-h-[90vh] overflow-y-auto shadow-2xl border border-neutral-200 animate-in zoom-in-95 duration-200">
            <form onSubmit={handleSubmit} className="p-6 md:p-8 space-y-6">
              <div className="flex items-center justify-between pb-4 border-b border-neutral-100">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
                    <Truck className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-neutral-900">
                      {isEditing ? 'Configure Shipping Method' : 'Create Shipping Method'}
                    </h3>
                    <p className="text-xs text-neutral-500">
                      Set pricing model (Fixed Fee or Percentage), transit times, and promotional badges.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="w-8 h-8 rounded-full bg-neutral-100 text-neutral-500 hover:bg-neutral-200 flex items-center justify-center transition-colors"
                >
                  ✕
                </button>
              </div>

              {formError && (
                <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-semibold flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{formError}</span>
                </div>
              )}

              {/* Pricing Type Selector (Fixed vs Percentage) */}
              <div className="space-y-2">
                <label className="text-xs font-bold text-neutral-800 uppercase tracking-wider">
                  Pricing Model <span className="text-rose-500">*</span>
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setFormState((prev) => ({ ...prev, pricingType: 'fixed' }))}
                    className={`flex items-start gap-3 p-3.5 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                      formState.pricingType === 'fixed'
                        ? 'border-primary bg-primary/5 ring-1 ring-primary'
                        : 'border-neutral-200 hover:border-neutral-300 bg-white'
                    }`}
                  >
                    <div className={`p-2 rounded-xl shrink-0 ${formState.pricingType === 'fixed' ? 'bg-primary text-white' : 'bg-neutral-100 text-neutral-600'}`}>
                      <DollarSign className="w-4 h-4" />
                    </div>
                    <div>
                      <span className="font-bold text-neutral-900 text-sm block">Fixed Flat Rate</span>
                      <span className="text-xs text-neutral-500 leading-tight block mt-0.5">
                        Fixed dollar charge per order (e.g. $150.00 flat)
                      </span>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setFormState((prev) => ({ ...prev, pricingType: 'percentage' }))}
                    className={`flex items-start gap-3 p-3.5 rounded-2xl border-2 text-left transition-all cursor-pointer ${
                      formState.pricingType === 'percentage'
                        ? 'border-primary bg-primary/5 ring-1 ring-primary'
                        : 'border-neutral-200 hover:border-neutral-300 bg-white'
                    }`}
                  >
                    <div className={`p-2 rounded-xl shrink-0 ${formState.pricingType === 'percentage' ? 'bg-primary text-white' : 'bg-neutral-100 text-neutral-600'}`}>
                      <Percent className="w-4 h-4" />
                    </div>
                    <div>
                      <span className="font-bold text-neutral-900 text-sm block">Percentage (%)</span>
                      <span className="text-xs text-neutral-500 leading-tight block mt-0.5">
                        Dynamic percent of cart merchandise value
                      </span>
                    </div>
                  </button>
                </div>
              </div>

              {/* Rate Input */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-neutral-700">
                    {formState.pricingType === 'fixed' ? 'Fixed Fee Amount ($ USD)' : 'Percentage Rate (% of Subtotal)'}{' '}
                    <span className="text-rose-500">*</span>
                  </label>
                  <div className="relative">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-400 font-bold text-sm">
                      {formState.pricingType === 'fixed' ? '$' : '%'}
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      required
                      value={formState.rate}
                      onChange={(e) => setFormState((prev) => ({ ...prev, rate: e.target.value }))}
                      placeholder={formState.pricingType === 'fixed' ? '150.00' : '8.5'}
                      className="w-full pl-8 pr-4 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 font-bold text-sm focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                    />
                  </div>
                  <p className="text-[11px] text-neutral-400">
                    {formState.pricingType === 'fixed'
                      ? 'Flat amount billed regardless of order size.'
                      : 'E.g. 7.5 means 7.5% surcharge on liquidation lots.'}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-neutral-700">
                    Sort Order
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={formState.sortOrder}
                    onChange={(e) => setFormState((prev) => ({ ...prev, sortOrder: e.target.value }))}
                    className="w-full px-3.5 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 text-sm focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                  />
                  <p className="text-[11px] text-neutral-400">Determines display sequence on checkout.</p>
                </div>
              </div>

              {/* Conditional Floor and Cap for Percentage */}
              {formState.pricingType === 'percentage' && (
                <div className="p-4 bg-purple-50/70 border border-purple-100 rounded-2xl space-y-3">
                  <div className="flex items-center gap-2">
                    <Sliders className="w-4 h-4 text-purple-700" />
                    <span className="text-xs font-bold text-purple-900 uppercase tracking-wider">
                      Percentage Safeguards (Optional Floor & Cap)
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-purple-950">Minimum Floor ($)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={formState.minCharge}
                        onChange={(e) => setFormState((prev) => ({ ...prev, minCharge: e.target.value }))}
                        placeholder="e.g. 75.00"
                        className="w-full px-3 py-2 bg-white border border-purple-200 rounded-xl text-neutral-900 text-xs font-semibold focus:ring-2 focus:ring-purple-300 outline-hidden"
                      />
                      <p className="text-[10px] text-purple-700">Minimum shipping charged even on small orders.</p>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-purple-950">Maximum Ceiling ($)</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={formState.maxCharge}
                        onChange={(e) => setFormState((prev) => ({ ...prev, maxCharge: e.target.value }))}
                        placeholder="e.g. 500.00"
                        className="w-full px-3 py-2 bg-white border border-purple-200 rounded-xl text-neutral-900 text-xs font-semibold focus:ring-2 focus:ring-purple-300 outline-hidden"
                      />
                      <p className="text-[10px] text-purple-700">Maximum cap so large orders aren&apos;t overcharged.</p>
                    </div>
                  </div>
                </div>
              )}

              {/* Basic Info */}
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-neutral-700">
                    Method Name <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={formState.name}
                    onChange={(e) => setFormState((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder="e.g. Standard LTL Freight (Commercial Dock / Curbside)"
                    className="w-full px-3.5 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 text-sm focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-neutral-700">
                      System Code Identifier <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={formState.code}
                      onChange={(e) => setFormState((prev) => ({ ...prev, code: e.target.value }))}
                      placeholder="e.g. ltl_standard"
                      className="w-full px-3.5 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 font-mono text-xs focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-neutral-700">Promotional Badge</label>
                    <input
                      type="text"
                      value={formState.badge}
                      onChange={(e) => setFormState((prev) => ({ ...prev, badge: e.target.value }))}
                      placeholder="e.g. MOST POPULAR, EXPEDITED"
                      className="w-full px-3.5 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 text-sm focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-neutral-700">Estimated Transit Time</label>
                    <input
                      type="text"
                      value={formState.estimatedTransit}
                      onChange={(e) => setFormState((prev) => ({ ...prev, estimatedTransit: e.target.value }))}
                      placeholder="e.g. 3–5 Business Days"
                      className="w-full px-3.5 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 text-sm focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                    />
                  </div>

                  <div className="space-y-1.5 flex flex-col justify-end">
                    <label className="flex items-center gap-3 p-2.5 bg-neutral-50 border border-neutral-200 rounded-xl cursor-pointer">
                      <input
                        type="checkbox"
                        checked={formState.isActive}
                        onChange={(e) => setFormState((prev) => ({ ...prev, isActive: e.target.checked }))}
                        className="w-4 h-4 text-primary rounded-sm focus:ring-primary"
                      />
                      <span className="text-xs font-bold text-neutral-900">Active on Checkout</span>
                    </label>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-neutral-700">Description & Customer Delivery Notes</label>
                  <textarea
                    rows={2}
                    value={formState.description}
                    onChange={(e) => setFormState((prev) => ({ ...prev, description: e.target.value }))}
                    placeholder="e.g. 3–5 Business Days • Scheduled delivery appointment included"
                    className="w-full px-3.5 py-2.5 bg-neutral-50 border border-neutral-200 rounded-xl text-neutral-900 text-sm focus:bg-white focus:border-primary focus:ring-2 focus:ring-primary/20 outline-hidden"
                  />
                </div>
              </div>

              {/* Live Checkout Preview */}
              <div className="space-y-2 pt-2 border-t border-neutral-100">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-neutral-500 uppercase tracking-wider flex items-center gap-1.5">
                    <Eye className="w-3.5 h-3.5" /> Buyer Checkout Preview
                  </span>
                  <span className="text-[11px] text-neutral-400">On a ${simulatedSubtotal.toLocaleString()} test order</span>
                </div>

                <div className="p-4 rounded-2xl border-2 border-primary bg-primary/5 ring-1 ring-primary flex items-center justify-between">
                  <div className="flex items-start gap-3">
                    <div className="w-4 h-4 rounded-full border-2 border-primary bg-primary mt-0.5 flex items-center justify-center">
                      <div className="w-1.5 h-1.5 bg-white rounded-full" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-neutral-900 text-sm">
                          {formState.name || 'Sample Shipping Method Name'}
                        </span>
                        {formState.badge && (
                          <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-primary text-white">
                            {formState.badge}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-neutral-500 mt-1">
                        {formState.description || 'Estimated delivery notes display here.'}
                      </p>
                    </div>
                  </div>
                  <div className="text-right shrink-0 pl-3">
                    <div className="text-base font-black text-neutral-900">
                      ${formPreviewRate.cost.toFixed(2)}
                    </div>
                    {formState.pricingType === 'percentage' && (
                      <div className="text-[10px] text-primary font-bold">
                        ({formState.rate}% of order)
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-3 pt-4 border-t border-neutral-100">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-5 py-2.5 text-sm font-bold text-neutral-600 hover:text-neutral-900 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-6 py-2.5 bg-neutral-900 hover:bg-neutral-800 disabled:opacity-50 text-white rounded-xl text-sm font-bold shadow-md transition-all cursor-pointer flex items-center gap-2"
                >
                  {isSubmitting && <RefreshCw className="w-4 h-4 animate-spin" />}
                  {isEditing ? 'Save Changes' : 'Create Method'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── DELETE CONFIRMATION MODAL ────────────────────────────────────────── */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-950/60 backdrop-blur-xs animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-neutral-200 animate-in zoom-in-95 duration-200 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center">
              <Trash2 className="w-6 h-6" />
            </div>

            <div>
              <h3 className="text-lg font-bold text-neutral-900">Remove Shipping Method?</h3>
              <p className="text-xs text-neutral-500 mt-1 leading-relaxed">
                Are you sure you want to remove &quot;<strong>{deleteTarget.name}</strong>&quot;?
                If historical orders exist using this shipping tier, it will be safely disabled instead of breaking past records.
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 text-sm font-bold text-neutral-600 hover:text-neutral-900 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeleteConfirm}
                disabled={isDeleting}
                className="px-5 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-xl text-sm font-bold shadow-sm transition-all cursor-pointer flex items-center gap-2"
              >
                {isDeleting && <RefreshCw className="w-4 h-4 animate-spin" />}
                Confirm Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
