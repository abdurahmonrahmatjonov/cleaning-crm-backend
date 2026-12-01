// Excel in uz/ru locales expects ";" between cells and "," in decimals; the BOM makes it read UTF-8.
const cell = (v) => {
  if (typeof v === 'number') return String(v).replace('.', ',');
  let s = String(v ?? '');
  if (/^[\s]*[=+\-@]/.test(s)) s = `'${s}`; // text must never run as a formula
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsv = (header, rows) => '﻿' + [header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n') + '\r\n';

/** "+998901234567" -> "998 90 123 45 67": the spaces keep Excel from turning it into a number. */
export const csvPhone = (p) => {
  const d = p.replace(/\D/g, '');
  return /^998\d{9}$/.test(d) ? `998 ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8, 10)} ${d.slice(10)}` : d.replace(/(\d{3})(?=\d)/g, '$1 ');
};
