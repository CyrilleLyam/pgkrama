export function singular(name: string): string {
  const n = name.replace(/_/g, ' ');
  const lower = n.toLowerCase();
  if (/ies$/.test(lower) && lower.length > 4) return n.slice(0, -3) + 'y';
  if (/(ss|us|is)$/.test(lower)) return n;
  if (/(sses|xes|zes|ches|shes)$/.test(lower)) return n.slice(0, -2);
  if (/s$/.test(lower) && lower.length > 3) return n.slice(0, -1);
  return n;
}
