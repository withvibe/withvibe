/** Exact integer formatting, including sub-minor precision; no assumed currency or cents. */
export function formatBillingMoney(value: string | null | undefined, currency: string | null | undefined): string {
  if (value == null || !currency || !/^-?\d+$/.test(value)) return "Unavailable";
  try {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
    if (digits === undefined) return "Unavailable";
    const scale = BigInt(10) ** BigInt(6 + digits);
    const raw = BigInt(value);
    const absolute = raw < BigInt(0) ? -raw : raw;
    const fraction = (absolute % scale).toString().padStart(6 + digits, "0").replace(/0+$/, "");
    return `${currency.toUpperCase()} ${raw < BigInt(0) ? "−" : ""}${(absolute / scale).toLocaleString("en")}${fraction ? `.${fraction}` : ""}`;
  } catch { return "Unavailable"; }
}
