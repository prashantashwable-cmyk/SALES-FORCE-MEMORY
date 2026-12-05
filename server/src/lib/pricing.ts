/** Pure commercial calculations (unit-tested). All amounts in INR, 2-decimal rounding. */

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export type LineCategory = 'equipment' | 'manufacturing' | 'installation' | 'transportation' | 'civil' | 'electrical' | 'other';

export interface LineInput {
  category: LineCategory;
  description: string;
  quantity: number;
  unit_price: number;
}

export interface ScheduleInput {
  key: string;
  name: string;
  percentage: number;
  trigger_type?: string;
  trigger_ref?: string;
}

export interface PricingInput {
  lines: LineInput[];
  discount_type: 'none' | 'percent' | 'amount';
  discount_value: number;
  tax_rates: Partial<Record<LineCategory, number>>;
  payment_schedule: ScheduleInput[];
}

export interface PricingResult {
  lines: (LineInput & { amount: number; allocated_discount: number; tax_rate: number; tax_amount: number })[];
  subtotal: number;
  discount_amount: number;
  discount_pct: number;
  taxable_amount: number;
  tax_amount: number;
  tax_breakdown: { rate: number; taxable: number; tax: number }[];
  effective_tax_rate: number;
  total: number;
  payment_schedule: (ScheduleInput & { amount: number })[];
  advance_amount: number;
}

/** Splits `total` across weights; rounding remainder goes to the largest fractional parts (sums exactly). */
export function allocate(total: number, weights: number[]): number[] {
  const cents = Math.round(total * 100);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (cents * w) / sum);
  const floors = raw.map(Math.floor);
  let rem = cents - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac);
  for (let k = 0; k < order.length && rem > 0; k++, rem--) floors[order[k].i] += 1;
  return floors.map((c) => c / 100);
}

export function validateSchedule(schedule: ScheduleInput[]): string | null {
  if (!schedule.length) return 'Payment schedule must have at least one milestone';
  if (schedule.some((s) => s.percentage < 0 || s.percentage > 100)) return 'Milestone percentages must be between 0 and 100';
  const total = schedule.reduce((a, s) => a + Number(s.percentage), 0);
  if (Math.abs(total - 100) > 0.001) return `Payment schedule percentages must total 100 (currently ${round2(total)})`;
  const keys = new Set(schedule.map((s) => s.key));
  if (keys.size !== schedule.length) return 'Payment milestone keys must be unique';
  return null;
}

export function computePricing(input: PricingInput): PricingResult {
  const lines = input.lines.map((l) => ({ ...l, amount: round2(Number(l.quantity) * Number(l.unit_price)) }));
  const subtotal = round2(lines.reduce((a, l) => a + l.amount, 0));
  let discount = 0;
  if (input.discount_type === 'percent') {
    if (input.discount_value > 100) throw new Error('Discount percentage cannot exceed 100');
    discount = round2((subtotal * input.discount_value) / 100);
  } else if (input.discount_type === 'amount') {
    discount = round2(input.discount_value);
  }
  if (discount > subtotal) throw new Error('Discount cannot exceed the subtotal');
  const allocated = allocate(discount, lines.map((l) => l.amount));
  const byRate = new Map<number, number>();
  const withTax = lines.map((l, i) => {
    const rate = Number(input.tax_rates[l.category] ?? 0);
    const taxable = round2(l.amount - allocated[i]);
    byRate.set(rate, round2((byRate.get(rate) ?? 0) + taxable));
    return { ...l, allocated_discount: allocated[i], tax_rate: rate, tax_amount: round2((taxable * rate) / 100) };
  });
  const tax_breakdown = [...byRate.entries()].sort((a, b) => a[0] - b[0]).map(([rate, taxable]) => ({ rate, taxable, tax: round2((taxable * rate) / 100) }));
  const taxable_amount = round2(subtotal - discount);
  const tax_amount = round2(tax_breakdown.reduce((a, t) => a + t.tax, 0));
  const total = round2(taxable_amount + tax_amount);
  const scheduleError = validateSchedule(input.payment_schedule);
  if (scheduleError) throw new Error(scheduleError);
  const amounts = allocate(total, input.payment_schedule.map((s) => Number(s.percentage)));
  const payment_schedule = input.payment_schedule.map((s, i) => ({ ...s, amount: amounts[i] }));
  return {
    lines: withTax,
    subtotal,
    discount_amount: discount,
    discount_pct: subtotal > 0 ? round2((discount / subtotal) * 100) : 0,
    taxable_amount,
    tax_amount,
    tax_breakdown,
    effective_tax_rate: taxable_amount > 0 ? round2((tax_amount / taxable_amount) * 100) : 0,
    total,
    payment_schedule,
    advance_amount: payment_schedule[0]?.amount ?? 0,
  };
}

export interface ProductPricing {
  base_price: number;
  included_stops: number;
  price_per_extra_stop: number;
  standard_installation_cost: number;
  name: string;
}

/** Applies the configured product price list: base price + extra stops, per lift. */
export function productLines(product: ProductPricing, stops: number, liftCount: number): LineInput[] {
  const extra = Math.max(0, stops - product.included_stops);
  const unit = round2(Number(product.base_price) + extra * Number(product.price_per_extra_stop));
  const lines: LineInput[] = [
    { category: 'equipment', description: `${product.name} (${stops} stops)`, quantity: liftCount, unit_price: unit },
  ];
  if (Number(product.standard_installation_cost) > 0) {
    lines.push({ category: 'installation', description: 'Installation, testing and commissioning', quantity: liftCount, unit_price: Number(product.standard_installation_cost) });
  }
  return lines;
}

export type ApprovalLevel = 'none' | 'manager' | 'owner';

/** Determines which authority must approve a quotation before issue. */
export function quotationApprovalLevel(discountPct: number, managerLimitPct: number, requireManager: boolean, priceException: boolean): ApprovalLevel {
  if (priceException || discountPct > managerLimitPct) return 'owner';
  if (requireManager || discountPct > 0) return 'manager';
  return 'none';
}

/** Commission on a verified collection. Fixed rules accrue pro-rata to the share of the contract collected. */
export function computeCommission(
  rule: { basis: 'percentage' | 'fixed'; rate: number | null; fixed_amount: number | null; amount_basis: 'gross' | 'net_of_tax' },
  collection: number,
  contractValue: number,
  effectiveTaxRatePct: number,
): { eligible: number; amount: number; basis: string } {
  const eligible = rule.amount_basis === 'net_of_tax' ? round2(collection / (1 + effectiveTaxRatePct / 100)) : round2(collection);
  if (rule.basis === 'percentage') {
    const rate = Number(rule.rate ?? 0);
    return { eligible, amount: round2((eligible * rate) / 100), basis: `${rate}% of ${rule.amount_basis === 'net_of_tax' ? 'net-of-tax' : 'gross'} verified collection ₹${eligible}` };
  }
  const fixed = Number(rule.fixed_amount ?? 0);
  const share = contractValue > 0 ? collection / contractValue : 0;
  return { eligible, amount: round2(fixed * share), basis: `Fixed ₹${fixed} × collected share ${round2(share * 100)}% of contract ₹${contractValue}` };
}
