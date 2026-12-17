// /proc/<pid>/stat text -> comm (field 2) and fields 3.. (f[0] = field 3). The
// comm field may contain spaces/parens, so split after the LAST ')'. Used by
// external.ts and governor-usage.ts; no imports, so it adds no import cycle.
export function splitProcStat(stat: string): { comm: string; f: string[] } | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  return { comm: stat.slice(open + 1, close), f: stat.slice(close + 2).split(" ") };
}
