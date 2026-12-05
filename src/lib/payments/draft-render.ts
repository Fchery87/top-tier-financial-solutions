import { amountInWords } from '@/lib/payments/amount-words';

export type DraftPrintData = {
  payeeName: string;
  signerName: string;
  routingNumber: string;
  accountNumber: string;
  amountCents: number;
  invoiceNumber: string;
  attemptId: string;
  printedBy: string;
  printedAt: Date;
};

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

/** The print page for one remotely created check. Every value is escaped; the page is for printing on check stock. */
export function renderDraftHtml(data: DraftPrintData): string {
  const dollars = `$${(data.amountCents / 100).toFixed(2)}`;
  const checkNumber = data.attemptId.slice(0, 8).toUpperCase();
  const micr = `⑆${esc(data.routingNumber)}⑆ ${esc(data.accountNumber)}⑈ ${esc(checkNumber)}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Demand draft ${esc(checkNumber)}</title>
<style>
  body { font-family: Arial, sans-serif; margin: 24px; }
  .draft { position: relative; border: 1px solid #000; width: 7.5in; height: 3.25in; padding: 16px; box-sizing: border-box; }
  .row { display: flex; justify-content: space-between; }
  .legend { margin-top: 12px; font-size: 13px; font-weight: bold; }
  .micr { position: absolute; left: 16px; right: 16px; bottom: 12px; font-family: "MICR", "Courier New", monospace; letter-spacing: 2px; font-size: 16px; }
  .mark { margin-top: 14px; font-size: 11px; color: #555; }
  @media print { .mark { display: block; } }
</style></head>
<body>
<div class="draft">
  <div class="row"><div>${esc(data.signerName)}</div><div>No. ${esc(checkNumber)}</div></div>
  <div class="row" style="margin-top:18px"><div>Pay to the order of <strong>${esc(data.payeeName)}</strong></div><div><strong>${esc(dollars)}</strong></div></div>
  <div style="margin-top:10px">${esc(amountInWords(data.amountCents))}</div>
  <div class="legend">Authorized by your depositor. No signature required.</div>
  <div style="margin-top:10px;font-size:12px">Memo: Invoice ${esc(data.invoiceNumber)}</div>
  <div class="micr">${micr}</div>
</div>
<p class="mark">Printed by ${esc(data.printedBy)} at ${esc(data.printedAt.toISOString())}. Contains a full account number: handle as confidential and do not save or email this page.</p>
</body></html>`;
}
