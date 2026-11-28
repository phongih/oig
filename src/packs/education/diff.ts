/** Line-level change between two versions of a page; whitespace-insensitive, capped. */
export function lineDiff(before: string, after: string, max = 40): { added: string[]; removed: string[] } {
  const norm = (s: string) => s.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length > 1);
  const a = norm(before), b = norm(after);
  const setA = new Set(a), setB = new Set(b);
  return {
    added: b.filter((l) => !setA.has(l)).slice(0, max),
    removed: a.filter((l) => !setB.has(l)).slice(0, max),
  };
}
