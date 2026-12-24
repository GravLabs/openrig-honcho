// K3/K4 (v0.6.8, ADR-0028 decision 3 + amendment 1 A/F): the reciprocal-rank
// fusion shared by searchSnapshot (search + the claim pointer) and the recall
// hook. One definition, two call sites - never copy it.
//
// Honcho's list keeps today's order; the keyword list is its own ranking. An
// id in both lists scores BOTH ranks (reciprocal rank, k = 60); an id in one
// scores the one. The fused order is the union sorted by score, stable so
// equal scores keep Honcho items before keyword-only ones in their input
// order. kwHits counts the keyword ids present in the fused order.

const K = 60;

/**
 * Fuse two ordered id lists by reciprocal rank. Returns the fused id order
 * (deduped, both-list ids scored from both ranks) and the count of keyword
 * ids present in it. Empty keyword list -> Honcho order unchanged, 0.
 */
export function fuseRrfIds(honchoIds: string[], kwIds: string[]): { order: string[]; kwHits: number } {
  if (kwIds.length === 0) return { order: honchoIds.slice(), kwHits: 0 };
  const score = new Map<string, number>();
  honchoIds.forEach((id, i) => {
    score.set(id, 1 / (K + i + 1));
  });
  kwIds.forEach((id, j) => {
    score.set(id, (score.get(id) ?? 0) + 1 / (K + j + 1));
  });
  const seen = new Set<string>();
  const all: string[] = [];
  for (const id of [...honchoIds, ...kwIds]) {
    if (seen.has(id)) continue;
    seen.add(id);
    all.push(id);
  }
  const order = all.sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0));
  const kwSet = new Set(kwIds);
  return { order, kwHits: order.filter((id) => kwSet.has(id)).length };
}