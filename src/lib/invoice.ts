import type { AppSettings, SalesOrder, DetailFieldsConfig, InvoiceMetadata, GstMode, GstTaxType } from "@/types";
import { lineGst, lineNet } from "./calc";
import { computeGstLine, detectTaxType, groupTaxSlabs, resolvePlaceOfSupply } from "./gst";
import { getOrderPaymentInfo } from "./utils";

// ---- Indian rupee → words (for "Total amount in words") ------------------
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
  "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function twoDigits(n: number): string {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? "-" + ONES[n % 10] : ""}`;
}
function threeDigits(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return `${h ? ONES[h] + " Hundred" + (r ? " And " : "") : ""}${r ? twoDigits(r) : ""}`;
}
export function rupeesInWords(amount: number): string {
  const safe = Math.max(0, Number(amount) || 0);
  const rupees = Math.floor(safe);
  const paise = Math.round((safe - rupees) * 100);
  const formatInt = (n: number) => {
    if (n === 0) return "Zero";
    const crore = Math.floor(n / 10000000);
    const lakh = Math.floor((n % 10000000) / 100000);
    const thousand = Math.floor((n % 100000) / 1000);
    const rest = n % 1000;
    let words = "";
    if (crore) words += threeDigits(crore) + " Crore ";
    if (lakh) words += threeDigits(lakh) + " Lakh ";
    if (thousand) words += threeDigits(thousand) + " Thousand ";
    if (rest) words += threeDigits(rest);
    return words.trim().replace(/\s+/g, " ");
  };
  const rupeePart = `${formatInt(rupees)} Rupees`;
  if (paise > 0) {
    return `${rupeePart} and ${twoDigits(paise)} Paise Only`;
  }
  return `${rupeePart} Only`;
}

const esc = (s: string) =>
  String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const money = (n: number) =>
  "₹ " + Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---- Simplified Zepto-style GST Tax Invoice HTML -------------------------
export function buildGstInvoiceHtml(
  order: SalesOrder,
  s: AppSettings,
  detailFields: DetailFieldsConfig = {
    amountPaid: false,
    amountToBePaid: false,
    paymentStatus: false,
    totalGst: true,
    gstColumn: true,
    source: false,
    placeOfSupply: true,
    delivery: false,
  },
  metadata?: InvoiceMetadata
): string {
  const gstMode: GstMode =
    order.gstMode && order.gstMode !== "none"
      ? order.gstMode
      : (order.gstTotal || 0) > 0
      ? "exclusive"
      : "inclusive";

  const sellerGstin = (s.companyGstin || "27AAQCP2316P1ZT").trim().toUpperCase();
  const resolvedCustomerGstin = (metadata?.customerGstin || order.customerGstin || "").trim().toUpperCase();
  const resolvedPlaceOfSupply = resolvePlaceOfSupply(
    metadata?.placeOfSupply || order.placeOfSupply,
    resolvedCustomerGstin,
    s.companyState
  );
  const taxType: GstTaxType =
    order.gstType || detectTaxType(sellerGstin || s.companyState, resolvedPlaceOfSupply, resolvedCustomerGstin);
  const isIgst = taxType === "igst";

  const gstPrefix = s.gstInvoicePrefix || s.invoicePrefix;
  const inv = order.gstInvoiceNo ? `${gstPrefix}${order.gstInvoiceNo}` : `${gstPrefix}${order.orderNo}`;
  const dateStr = metadata?.placementDateTime || new Date(order.createdAt).toLocaleDateString("en-GB");
  const paymentInfo = getOrderPaymentInfo(order);

  const resolvedSalonName = metadata?.salonName || order.salonName || "-";
  const resolvedOwnerName = metadata?.ownerName || (order as any).ownerName || "-";
  const resolvedPhone =
    metadata?.ownerPhone ||
    metadata?.contactNumber ||
    (order as any).ownerPhone ||
    (order as any).phone ||
    (order as any).customerPhone ||
    (order as any).contactDetails?.phone ||
    "-";
  const resolvedAddress = metadata?.salonAddress || "-";

  const allLinesZeroGst = order.lines.every((l) => !(Number(l.gstRate) > 0));
  const fallbackGstRate = Number(s.defaultGst) > 0 ? Number(s.defaultGst) : 18;
  const computedLines = order.lines.map((l) => {
    const effectiveLine = allLinesZeroGst ? { ...l, gstRate: fallbackGstRate } : l;
    return {
      raw: effectiveLine,
      calc: computeGstLine(effectiveLine, gstMode, taxType),
    };
  });

  const totalQty = computedLines.reduce((sum, x) => sum + x.calc.qty, 0);
  const totalTaxable = computedLines.reduce((sum, x) => sum + x.calc.taxableValue, 0);
  const totalCgst = computedLines.reduce((sum, x) => sum + x.calc.cgstAmount, 0);
  const totalSgst = computedLines.reduce((sum, x) => sum + x.calc.sgstAmount, 0);
  const totalIgst = computedLines.reduce((sum, x) => sum + x.calc.igstAmount, 0);
  const itemsGrandTotal = computedLines.reduce((sum, x) => sum + x.calc.lineTotal, 0);

  const extraCharges = order.extraCharges || [];
  const extraChargesTotal = extraCharges.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  const grandTotal = Math.round((itemsGrandTotal + extraChargesTotal + Number.EPSILON) * 100) / 100;

  const totalSavings = order.lines.reduce((sum, l) => {
    const mrp = Number((l as any).mrp ?? 0);
    if (mrp <= 0) return sum;
    const perUnitGross =
      gstMode === "exclusive" ? l.price * (1 + (Number(l.gstRate) || 0) / 100) : l.price;
    return sum + Math.max(0, mrp - perUnitGross) * l.qty;
  }, 0);

  const slabs = groupTaxSlabs(computedLines.map((x) => x.calc));

  const itemRows = computedLines
    .map(({ raw: l, calc }, idx) => {
      const mrpVal = Number((l as any).mrp ?? 0);
      const discText = calc.discount > 0 ? `₹${calc.discount.toFixed(2)}` : "0.00";
      return `
      <tr>
        <td class="ctr">${idx + 1}</td>
        <td class="desc">
          <div class="item-name">${esc(l.name)}</div>
          ${l.description ? `<div class="item-sub">${esc(l.description)}</div>` : ""}
        </td>
        <td class="ctr">${esc(l.hsnCode || "—")}</td>
        <td class="num">${calc.qty}</td>
        <td class="num">${mrpVal > 0 ? mrpVal.toFixed(2) : "—"}</td>
        <td class="num">${calc.baseUnitRate.toFixed(2)}</td>
        <td class="num">${discText}</td>
        <td class="num">${calc.taxableValue.toFixed(2)}</td>
        ${
          isIgst
            ? `<td class="num">${calc.igstRate.toFixed(1)}%</td><td class="num">${calc.igstAmount.toFixed(2)}</td>`
            : `<td class="num">${calc.cgstRate.toFixed(1)}%</td><td class="num">${calc.cgstAmount.toFixed(2)}</td><td class="num">${calc.sgstRate.toFixed(1)}%</td><td class="num">${calc.sgstAmount.toFixed(2)}</td>`
        }
        <td class="num amt">${calc.lineTotal.toFixed(2)}</td>
      </tr>`;
    })
    .join("");

  const slabRows = slabs
    .map(
      (sl) => `
      <tr>
        <td class="ctr">${sl.gstRate.toFixed(1)}%</td>
        <td class="num">${money(sl.taxableValue)}</td>
        ${
          isIgst
            ? `<td class="num">${money(sl.igstAmount)}</td>`
            : `<td class="num">${money(sl.cgstAmount)}</td><td class="num">${money(sl.sgstAmount)}</td>`
        }
        <td class="num amt">${money(sl.totalTax)}</td>
      </tr>`
    )
    .join("");

  const chargesRows = extraCharges
    .map((c) => {
      const amt = Number(c.amount) || 0;
      const amtStr = c.label === "Delivery Charges" && amt === 0 ? "Free" : money(amt);
      return `<div class="sum-row"><span>${esc(c.label || "Charge")} (Incl. of Taxes)</span><span>${amtStr}</span></div>`;
    })
    .join("");

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Tax Invoice ${esc(inv)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Helvetica, Arial, sans-serif; color: #111827; margin: 0; padding: 28px; font-size: 11.5px; line-height: 1.4; }
  .seller-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 12px; }
  .brand { display: flex; align-items: center; gap: 14px; }
  .invoice-logo { height: 48px; width: auto; object-fit: contain; }
  .seller-name { font-size: 18px; font-weight: 700; color: #111827; margin-bottom: 2px; }
  .seller-meta { color: #374151; font-size: 11px; }
  .seller-gst { margin-top: 3px; font-weight: 600; font-size: 11.5px; color: #111827; }
  .title-badge { text-align: right; }
  .title-badge .tag { display: inline-block; background: #1e1b4b; color: #fff; font-weight: 700; font-size: 13px; padding: 5px 12px; border-radius: 4px; letter-spacing: 0.6px; }
  .title-badge .sub { margin-top: 4px; font-size: 10.5px; color: #4b5563; }
  .banner { border-top: 2px solid #111827; border-bottom: 1.5px solid #111827; text-align: center; font-weight: 700; font-size: 13px; padding: 5px 0; letter-spacing: 0.8px; background: #f8fafc; }
  .info-grid { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
  .info-grid td { border: 1px solid #9ca3af; padding: 7px 9px; vertical-align: top; width: 50%; }
  .info-grid .subhead { font-weight: 700; font-size: 11px; text-transform: uppercase; color: #374151; background: #f3f4f6; }
  .kv { margin: 2px 0; }
  .kv strong { color: #111827; }
  table.items { width: 100%; border-collapse: collapse; margin-bottom: 12px; }
  table.items th, table.items td { border: 1px solid #9ca3af; padding: 6px 5px; font-size: 10.8px; }
  table.items thead th { background: #f3f4f6; font-weight: 700; color: #111827; text-align: center; }
  table.items tfoot td { background: #f8fafc; font-weight: 700; }
  .item-name { font-weight: 600; color: #111827; }
  .item-sub { font-size: 10px; color: #6b7280; margin-top: 1px; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .ctr { text-align: center; }
  .amt { font-weight: 700; }
  .bottom-split { display: flex; justify-content: space-between; gap: 20px; align-items: flex-start; margin-top: 8px; }
  .left-col { flex: 1; }
  .right-col { width: 300px; border: 1px solid #9ca3af; padding: 10px 12px; background: #fafafa; }
  .sum-row { display: flex; justify-content: space-between; padding: 3px 0; font-size: 11.5px; }
  .sum-grand { border-top: 1.5px solid #111827; margin-top: 6px; padding-top: 6px; font-weight: 700; font-size: 14px; color: #1e1b4b; }
  table.slabs { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
  table.slabs th, table.slabs td { border: 1px solid #d1d5db; padding: 4px 6px; font-size: 10.5px; }
  table.slabs th { background: #f3f4f6; font-weight: 600; }
  .words-box { margin-top: 6px; padding: 6px 8px; background: #f8fafc; border: 1px solid #e5e7eb; font-size: 11px; }
  .savings { margin-top: 12px; text-align: center; font-size: 13px; font-weight: 700; color: #15803d; border: 1.5px dashed #16a34a; padding: 7px; border-radius: 6px; background: #f0fdf4; }
  .decl { margin-top: 16px; display: flex; justify-content: space-between; align-items: flex-end; border-top: 1px solid #d1d5db; padding-top: 10px; font-size: 10.5px; color: #4b5563; }
  .sign-box { text-align: right; min-width: 180px; }
  .sign-line { margin-top: 28px; border-top: 1px solid #9ca3af; padding-top: 3px; font-weight: 600; color: #111827; }
  @media print { body { padding: 14px; } }
</style></head>
<body>
  <div class="seller-head">
    <div class="brand">
      <img src="/logo.jpg" class="invoice-logo" alt="Logo" />
      <div>
        <div class="seller-name">${esc(s.companyName)}</div>
        <div class="seller-meta">${esc([s.companyAddress, s.companyCity, s.companyState].filter(Boolean).join(", "))}</div>
        <div class="seller-meta">${esc([s.companyPhone, s.companyEmail].filter(Boolean).join(" · "))}</div>
        ${sellerGstin ? `<div class="seller-gst">GSTIN: ${esc(sellerGstin)}</div>` : ""}
      </div>
    </div>
    <div class="title-badge">
      <div class="tag">TAX INVOICE</div>
      <div class="sub">${isIgst ? "Inter-State (IGST)" : "Intra-State (CGST + SGST)"}</div>
    </div>
  </div>

  <div class="banner">TAX INVOICE</div>

  <table class="info-grid">
    <tr>
      <td>
        <div class="kv"><strong>Invoice No.:</strong> ${esc(inv)}</div>
        <div class="kv"><strong>Order No.:</strong> ${esc(order.orderNo)}</div>
      </td>
      <td>
        <div class="kv"><strong>Place Of Supply:</strong> ${esc(resolvedPlaceOfSupply)}</div>
        <div class="kv"><strong>Invoice Date:</strong> ${esc(dateStr)}</div>
      </td>
    </tr>
    <tr>
      <td class="subhead">Bill To</td>
      <td class="subhead">Ship To</td>
    </tr>
    <tr>
      <td>
        <div class="kv"><strong>${esc(resolvedSalonName)}</strong></div>
        ${resolvedOwnerName && resolvedOwnerName !== "-" ? `<div class="kv">Owner: ${esc(resolvedOwnerName)}</div>` : ""}
        <div class="kv">Phone: ${esc(resolvedPhone)}</div>
        <div class="kv">${esc(resolvedAddress)}</div>
        ${resolvedCustomerGstin ? `<div class="kv" style="margin-top:3px"><strong>Buyer GSTIN:</strong> ${esc(resolvedCustomerGstin)}</div>` : ""}
      </td>
      <td>
        <div class="kv"><strong>${esc(resolvedSalonName)}</strong></div>
        <div class="kv">${esc(resolvedAddress)}</div>
        <div class="kv">Contact: ${esc(resolvedPhone)}</div>
      </td>
    </tr>
  </table>

  <table class="items">
    <thead>
      <tr>
        <th style="width:28px">Sr</th>
        <th style="text-align:left">Item &amp; Description</th>
        <th style="width:68px">HSN/SAC</th>
        <th style="width:36px">Qty</th>
        <th style="width:58px">MRP</th>
        <th style="width:66px">Rate<br><span style="font-weight:400;font-size:9px">(Ex-GST)</span></th>
        <th style="width:54px">Disc.</th>
        <th style="width:68px">Taxable<br>Amt</th>
        ${
          isIgst
            ? `<th style="width:46px">IGST %</th><th style="width:62px">IGST Amt</th>`
            : `<th style="width:44px">CGST</th><th style="width:58px">CGST Amt</th><th style="width:44px">SGST</th><th style="width:58px">SGST Amt</th>`
        }
        <th style="width:72px">Total Amt</th>
      </tr>
    </thead>
    <tbody>${itemRows}</tbody>
    <tfoot>
      <tr>
        <td colspan="3" style="text-align:right">Total</td>
        <td class="num">${totalQty}</td>
        <td colspan="3"></td>
        <td class="num">${totalTaxable.toFixed(2)}</td>
        ${
          isIgst
            ? `<td></td><td class="num">${totalIgst.toFixed(2)}</td>`
            : `<td></td><td class="num">${totalCgst.toFixed(2)}</td><td></td><td class="num">${totalSgst.toFixed(2)}</td>`
        }
        <td class="num">${itemsGrandTotal.toFixed(2)}</td>
      </tr>
    </tfoot>
  </table>

  <div class="bottom-split">
    <div class="left-col">
      <div style="font-weight:700;font-size:11px;margin-bottom:4px;color:#374151">GST Tax Summary (Rate-wise)</div>
      <table class="slabs">
        <thead>
          <tr>
            <th>GST %</th>
            <th class="num">Taxable Value</th>
            ${isIgst ? `<th class="num">IGST Amt</th>` : `<th class="num">CGST Amt</th><th class="num">SGST Amt</th>`}
            <th class="num">Total Tax</th>
          </tr>
        </thead>
        <tbody>${slabRows}</tbody>
      </table>
      <div class="words-box">
        <strong>Total Amount in Words:</strong> ${esc(rupeesInWords(grandTotal))}
      </div>
    </div>

    <div class="right-col">
      <div class="sum-row"><span>Taxable Value</span><span>${money(totalTaxable)}</span></div>
      ${
        isIgst
          ? `<div class="sum-row"><span>IGST</span><span>${money(totalIgst)}</span></div>`
          : `<div class="sum-row"><span>CGST</span><span>${money(totalCgst)}</span></div><div class="sum-row"><span>SGST</span><span>${money(totalSgst)}</span></div>`
      }
      <div class="sum-row"><span>Item Total</span><span>${money(itemsGrandTotal)}</span></div>
      ${chargesRows}
      <div class="sum-row sum-grand"><span>Invoice Value</span><span>${money(grandTotal)}</span></div>
      ${(metadata?.previousBalance || 0) > 0 ? `<div class="sum-row"><span>Previous Balance</span><span>${money(metadata?.previousBalance || 0)}</span></div><div class="sum-row sum-grand"><span>Total Amount Due</span><span>${money((metadata?.previousBalance || 0) + paymentInfo.balanceAmount)}</span></div>` : ""}
      ${detailFields.amountPaid ? `<div class="sum-row" style="margin-top:4px"><span>Amount Paid</span><span>${money(paymentInfo.amountPaid)}</span></div>` : ""}
      ${detailFields.amountToBePaid ? `<div class="sum-row"><span>Balance Due</span><span>${money((metadata?.previousBalance || 0) + paymentInfo.balanceAmount)}</span></div>` : ""}
      ${detailFields.paymentStatus ? `<div class="sum-row"><span>Payment Status</span><span><strong>${esc(paymentInfo.statusText)}</strong></span></div>` : ""}
    </div>
  </div>

  ${totalSavings > 0 ? `<div class="savings">🎉 You saved ${money(totalSavings)} on MRP on this order!</div>` : ""}

  <div class="decl">
    <div style="max-width:65%">
      <div><strong>Whether GST is payable on reverse-charge:</strong> No.</div>
      ${order.invoiceNote ? `<div style="margin-top:4px"><strong>Note:</strong> ${esc(order.invoiceNote)}</div>` : ""}
      <div style="margin-top:4px;color:#6b7280">${esc([s.companyPhone, s.companyEmail, s.companyWebsite].filter(Boolean).join(" · "))}</div>
    </div>
    <div class="sign-box">
      <div>For <strong>${esc(s.companyName)}</strong></div>
      <div class="sign-line">Authorized Signatory</div>
    </div>
  </div>
</body></html>`;
}

export function printGstInvoice(
  order: SalesOrder,
  s: AppSettings,
  detailFields?: DetailFieldsConfig,
  metadata?: InvoiceMetadata
) {
  const html = buildGstInvoiceHtml(order, s, detailFields, metadata);
  const w = window.open("", "_blank", "width=900,height=1040");
  if (!w) {
    const blob = new Blob([html], { type: "text/html" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `Tax-Invoice-${s.gstInvoicePrefix || s.invoicePrefix}${order.gstInvoiceNo || order.orderNo}.html`;
    a.click();
    URL.revokeObjectURL(a.href);
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
  w.onload = () => setTimeout(() => w.print(), 300);
}

// ---- Standalone invoice HTML (matches the PureCuts layout) ---------------
export function buildInvoiceHtml(
  order: SalesOrder,
  s: AppSettings,
  detailFields: DetailFieldsConfig = {
    amountPaid: false,
    amountToBePaid: false,
    paymentStatus: false,
    totalGst: false,
    gstColumn: false,
    source: false,
    placeOfSupply: false,
    delivery: false,
  },
  metadata?: InvoiceMetadata
): string {
  const inv = `${s.invoicePrefix}${order.orderNo}`;
  const date = new Date(order.createdAt).toLocaleDateString("en-GB");
  const paymentInfo = getOrderPaymentInfo(order);
  const resolvedPhone =
    metadata?.ownerPhone ||
    metadata?.contactNumber ||
    (order as any).ownerPhone ||
    (order as any).phone ||
    (order as any).customerPhone ||
    (order as any).contactDetails?.phone ||
    "-";

  const gstMode: GstMode = order.gstMode || "exclusive";
  const showGst = gstMode !== "none";
  const rows = order.lines
    .map(
      (l) => {
        const calc = computeGstLine(l, gstMode);
        return `
        <tr>
          <td class="desc">${esc(l.name)}${l.description ? `<div style="color:#9ca3af;font-size:11px">${esc(l.description)}</div>` : ""}</td>
          <td class="num">${l.qty.toFixed(2)}</td>
          <td class="num">${l.price.toFixed(2)}</td>
          ${showGst && detailFields.gstColumn ? `<td class="num">${l.gstRate.toFixed(1)}%</td>` : ""}
          <td class="num amt">${money(calc.lineTotal)}</td>
        </tr>`;
      }
    )
    .join("");

  // Calculate savings: MRP - sellingPrice (l.price) * Quantity
  const totalSavings = order.lines.reduce((sum, l) => {
    const mrp = Number((l as any).mrp ?? l.price);
    const savingsPerUnit = Math.max(0, mrp - l.price);
    return sum + savingsPerUnit * l.qty;
  }, 0);

  const computedSubtotal = order.subtotal !== undefined ? order.subtotal : order.lines.reduce((s: number, l: any) => s + (Number(l.price) || 0) * (Number(l.qty) || 0), 0);
  const chargesRows = (order.extraCharges || [])
    .map(
      (c) => {
        const amtStr = c.label === "Delivery Charges" && c.amount === 0 ? "Free" : money(c.amount);
        return `
        <div class="row">
          <span>${esc(c.label || "Charge")}</span>
          <span>${amtStr}</span>
        </div>`;
      }
    )
    .join("");

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Invoice ${esc(inv)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Helvetica, Arial, sans-serif; color: #1f2937; margin: 0; padding: 40px; font-size: 13px; }
  .head { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #5b4b8a; padding-bottom: 20px; margin-bottom: 30px; }
  .brand { display: flex; align-items: center; gap: 16px; }
  .invoice-logo { height: 50px; width: auto; object-fit: contain; }
  .company { text-align: left; line-height: 1.4; }
  .company .name { font-size: 24px; font-weight: bold; color: #1f2937; margin-bottom: 4px; }
  .inv-title { text-align: right; }
  .inv-title .lbl { color: #4b5563; font-size: 10px; font-weight: 600; letter-spacing: 0.5px; }
  .inv-title .val { font-size: 28px; color: #5b4b8a; font-weight: bold; }
  .billto { line-height: 1.6; margin-bottom: 28px; }
  .meta { display: flex; gap: 64px; margin-bottom: 28px; }
  .meta .lbl { color: #5b6b8a; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; }
  thead th { text-align: left; color: #374151; font-weight: 600; border-bottom: 1px solid #d1d5db;
             padding: 8px 6px; font-size: 12px; }
  tbody td { padding: 10px 6px; border-bottom: 1px solid #eef0f3; }
  tbody tr:nth-child(even) { background: #fafafa; }
  .num { text-align: right; }
  .amt { font-weight: 500; }
  th.num { text-align: right; }
  .totals { display: flex; justify-content: space-between; margin-top: 28px; }
  .pc { color: #4b5563; }
  .totbox { width: 320px; }
  .totbox .row { display: flex; justify-content: space-between; padding: 6px 0; }
  .totbox .grand { color: #5b4b8a; font-weight: 600; }
  .words { text-align: right; margin-top: 4px; color: #6b7280; font-size: 12px; }
  .words .cap { color: #374151; }
  .foot { margin-top: 80px; display: flex; justify-content: space-between; color: #6b7280;
          border-top: 1px solid #e5e7eb; padding-top: 10px; font-size: 12px; }
  @media print { body { padding: 24px; } button { display: none; } }
</style></head>
<body>
  <div class="head">
    <div class="brand">
      <img src="/logo.jpg" class="invoice-logo" alt="PureCuts Logo" />
      <div class="company">
        <div class="name">${esc(s.companyName)}</div>
        <div>${esc(s.companyAddress)}</div>
        <div>${esc(s.companyCity)}</div>
        <div>${esc(s.companyState)}</div>
        ${showGst && s.companyGstin ? `<div>GSTIN: ${esc(s.companyGstin)}</div>` : ""}
      </div>
    </div>
    <div class="inv-title">
      <div class="lbl">INVOICE NUMBER</div>
      <div class="val">${esc(inv)}</div>
    </div>
  </div>

  <div class="billto">
    <div><strong>Salon Name:</strong> ${esc(metadata?.salonName || order.salonName || "-")}</div>
    <div><strong>Owner Name:</strong> ${esc(metadata?.ownerName || (order as any).ownerName || "-")}</div>
    <div><strong>Contact Number:</strong> ${esc(resolvedPhone)}</div>
    <div><strong>Address:</strong> ${esc(metadata?.salonAddress || "-")}</div>
    ${detailFields.placeOfSupply ? `<div style="margin-top:4px">Place of supply: ${esc(s.companyState.split(",")[0] || "Maharashtra")}</div>` : ""}
  </div>

  <div class="meta">
    <div><div class="lbl">Order Date & Time</div><div>${esc(metadata?.placementDateTime || date)}</div></div>
    ${detailFields.source ? `<div><div class="lbl">Source</div><div>${esc(order.orderNo)}</div></div>` : ""}
    ${detailFields.paymentStatus ? `<div><div class="lbl">Payment Status</div><div>${esc(paymentInfo.statusText)}</div></div>` : ""}
  </div>

  <table>
    <thead>
      <tr>
        <th>Description</th>
        <th class="num">Quantity</th>
        <th class="num">Unit Price (SP)</th>
        ${showGst && detailFields.gstColumn ? `<th class="num">GST %</th>` : ""}
        <th class="num">Amount</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <div class="totals">
    <div class="pc">Payment Communication: ${esc(inv)}</div>
    <div class="totbox">
      <div class="row"><span>Subtotal</span><span>${money(computedSubtotal)}</span></div>
      ${order.discountTotal && order.discountTotal > 0 ? `<div class="row"><span>Discount</span><span>- ${money(order.discountTotal)}</span></div>` : ""}
      ${showGst && detailFields.totalGst ? `<div class="row"><span>Total GST</span><span>${money(order.gstTotal)}</span></div>` : ""}
      ${chargesRows}
     <div class="row grand">
  <span>Current Order Bill</span>
  <span>${money(order.total)}</span>
</div>

${(metadata?.previousBalance || 0) > 0 ? `
  <div class="row">
    <span>Previous Outstanding Balance</span>
    <span>${money(metadata?.previousBalance || 0)}</span>
  </div>

  <div class="row grand">
    <span>Total Amount Due</span>
    <span>${money((metadata?.previousBalance || 0) + paymentInfo.balanceAmount)}</span>
  </div>
` : ""}

${detailFields.amountPaid ? `
  <div class="row">
    <span>Amount Paid</span>
    <span>${money(paymentInfo.amountPaid)}</span>
  </div>
` : ""}

${detailFields.amountToBePaid ? `
  <div class="row">
    <span>Amount To Be Paid</span>
    <span>${money((metadata?.previousBalance || 0) + paymentInfo.balanceAmount)}</span>
  </div>
` : ""}

      ${detailFields.paymentStatus ? `<div class="row"><span>Payment Status</span><span><strong>${esc(paymentInfo.statusText)}</strong></span></div>` : ""}
      <div class="words"><span class="cap">Total amount in words:</span><br>${esc(rupeesInWords(order.total))}</div>
    </div>
  </div>

  ${totalSavings > 0 ? `
  <div style="margin-top: 32px; text-align: center; font-size: 18px; font-weight: bold; color: #16a34a; border: 2px dashed #16a34a; padding: 12px; border-radius: 8px; background-color: #f0fdf4;">
    🎉 You saved ${money(totalSavings)} on this order!
  </div>
  ` : ""}

  ${order.invoiceNote ? `<div style="margin-top:28px;color:#4b5563;font-size:12px;border-top:1px solid #e5e7eb;padding-top:10px"><strong>Note:</strong> ${esc(order.invoiceNote)}</div>` : ""}

  <div class="foot">
    <div>${esc(s.companyPhone)} &nbsp; ${esc(s.companyEmail)} &nbsp; ${esc(s.companyWebsite)}</div>
    <div>Page 1 / 1</div>
  </div>
</body></html>`;
}

// ---- Print / save-as-PDF in a clean popup window -------------------------
export function printInvoice(
  order: SalesOrder,
  s: AppSettings,
  detailFields: DetailFieldsConfig = {
    amountPaid: false,
    amountToBePaid: false,
    paymentStatus: false,
    totalGst: false,
    gstColumn: false,
    source: false,
    placeOfSupply: false,
    delivery: false,
  },
  metadata?: InvoiceMetadata
) {
  const html = buildInvoiceHtml(order, s, detailFields, metadata);
  const w = window.open("", "_blank", "width=820,height=1000");
  if (!w) {
    // Popup blocked — fall back to a downloadable HTML file.
    const blob = new Blob([html], { type: "text/html" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `Invoice-${s.invoicePrefix}${order.orderNo}.html`;
    a.click();
    URL.revokeObjectURL(a.href);
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
  // Give the browser a tick to lay out before invoking print.
  w.onload = () => setTimeout(() => w.print(), 300);
}

// ---- WhatsApp share ------------------------------------------------------
// Builds a plain-text invoice summary and opens WhatsApp with it prefilled.
export function invoiceWhatsappText(
  order: SalesOrder,
  s: AppSettings,
  detailFields: DetailFieldsConfig = {
    amountPaid: false,
    amountToBePaid: false,
    paymentStatus: false,
    totalGst: false,
    gstColumn: false,
    source: false,
    placeOfSupply: false,
    delivery: false,
  },
  metadata?: InvoiceMetadata
): string {
  const inv = `${s.invoicePrefix}${order.orderNo}`;
  const paymentInfo = getOrderPaymentInfo(order);
  const gstMode: GstMode = order.gstMode || "exclusive";
  const lines = order.lines
    .map((l) => {
      const amt = detailFields.gstColumn ? computeGstLine(l, gstMode).lineTotal : lineNet(l);
      return `• ${l.name} ×${l.qty} — ${money(amt)}`;
    })
    .join("\n");

  const resolvedSalonName = metadata?.salonName || order.salonName || "-";
  const resolvedOwnerName = metadata?.ownerName || (order as any).ownerName || "-";
  const resolvedPhone =
    metadata?.ownerPhone ||
    metadata?.contactNumber ||
    (order as any).ownerPhone ||
    (order as any).phone ||
    (order as any).customerPhone ||
    (order as any).contactDetails?.phone ||
    "-";
  const resolvedAddress = metadata?.salonAddress || "-";
  const resolvedDateTime = metadata?.placementDateTime || new Date(order.createdAt).toLocaleDateString("en-GB");

  const computedSubtotal = order.subtotal !== undefined ? order.subtotal : order.lines.reduce((s: number, l: any) => s + (Number(l.price) || 0) * (Number(l.qty) || 0), 0);
  const chargesList = (order.extraCharges || [])
    .map((c) => {
      const amtStr = c.label === "Delivery Charges" && c.amount === 0 ? "Free" : money(c.amount);
      return `• ${c.label || "Charge"}: ${amtStr}`;
    })
    .filter(Boolean)
    .join("\n");

  return [
    `*${s.companyName}*`,
    `Invoice ${inv}`,
    `Customer (Salon): ${resolvedSalonName}`,
    `Owner: ${resolvedOwnerName}`,
    `Contact Number: ${resolvedPhone}`,
    `Address: ${resolvedAddress}`,
    `Order Placed: ${resolvedDateTime}`,
    detailFields.placeOfSupply ? `Place of supply: ${s.companyState.split(",")[0] || "Maharashtra"}` : "",
    "",
    lines,
    "",
    `Subtotal: ${money(computedSubtotal)}`,
    order.discountTotal && order.discountTotal > 0 ? `Discount: - ${money(order.discountTotal)}` : "",
    gstMode !== "none" && detailFields.totalGst ? `GST Total: ${money(order.gstTotal)}` : "",
    chargesList,
    `*Total Bill: ${money(order.total)}*`,
    detailFields.amountPaid ? `Amount Paid: ${money(paymentInfo.amountPaid)}` : "",
    detailFields.amountToBePaid ? `Amount To Be Paid: ${money(paymentInfo.balanceAmount)}` : "",
    detailFields.paymentStatus ? `*Payment Status: ${paymentInfo.statusText}*` : "",
    "",
    `${s.companyPhone} · ${s.companyWebsite}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function shareInvoiceWhatsapp(
  order: SalesOrder,
  s: AppSettings,
  phone?: string,
  detailFields: DetailFieldsConfig = {
    amountPaid: false,
    amountToBePaid: false,
    paymentStatus: false,
    totalGst: false,
    gstColumn: false,
    source: false,
    placeOfSupply: false,
    delivery: false,
  },
  metadata?: InvoiceMetadata
) {
  const text = encodeURIComponent(invoiceWhatsappText(order, s, detailFields, metadata));
  // Normalize an Indian number to wa.me format (digits only, default +91).
  const targetPhone = phone || metadata?.ownerPhone || metadata?.contactNumber || (order as any).ownerPhone || (order as any).phone || "";
  let num = (targetPhone || "").replace(/\D/g, "");
  if (num && num.length === 10) num = "91" + num;
  const base = num ? `https://wa.me/${num}` : `https://wa.me/`;
  window.open(`${base}?text=${text}`, "_blank");
}
