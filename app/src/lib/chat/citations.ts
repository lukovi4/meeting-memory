/** Line citations like [L2] in an answer, in order, without duplicates. */
export function extractCitations(answer: string): string[] {
  const ids: string[] = [];
  for (const bracket of answer.matchAll(/\[([^\]]*)\]/g)) {
    for (const id of bracket[1].match(/\bL\d+\b/g) ?? []) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}
