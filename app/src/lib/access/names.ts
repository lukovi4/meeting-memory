// Name matching and company-name lookup in text.
//
// A name never grants access: it can only close a recording (looks like a
// protected person) or trigger a question (looks like a candidate or a client
// contact). So matching is simple and explainable, with no models or distances:
//
// 1. Display name and full name are reduced to words: case-insensitive, no
//    diacritics ("José" = "Jose"), no punctuation or extra spaces.
// 2. Bracketed notes are dropped: "Jane Doe (Contoso)" -> "Jane Doe".
// 3. A device label like "Jane's iPad" -> the owner's name "Jane".
// 4. A one-word display name matches if it is the first name: "Jane" ~ "Jane Doe".
// 5. A display name of two or more words matches if every word maps to a
//    distinct word of the full name, either whole or as an initial ("H."), and
//    at least one maps whole. Order does not matter: "Doe Jane" ~ "Jane Doe",
//    "Jane D." ~ "Jane Doe".
//
// A company name is searched whole, on word boundaries, case-insensitively:
// "CONTOSO Ltd: invoice" contains "Contoso"; "Northwind" does not contain
// "Northwind Traders".

/** Words of a text: lowercase, no diacritics, letters and digits only. */
export function words(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Words of a participant's display name to compare with a person's name. */
export function nameWords(displayName: string): string[] {
  let s = displayName.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const device = /^\s*([^\s'’]+)['’]s\s/u.exec(s);
  if (device) s = device[1];
  return words(s);
}

function wordMatch(shown: string, full: string): "exact" | "initial" | null {
  if (shown === full) return "exact";
  if (shown.length === 1 && /\p{L}/u.test(shown) && full.startsWith(shown)) return "initial";
  return null;
}

/** Maps each shown word to a distinct full-name word; at least one must match whole. */
function assign(shown: string[], full: string[], used: boolean[], exact: boolean): boolean {
  if (shown.length === 0) return exact;
  const [head, ...rest] = shown;
  for (let i = 0; i < full.length; i++) {
    if (used[i]) continue;
    const m = wordMatch(head, full[i]);
    if (m === null) continue;
    used[i] = true;
    const ok = assign(rest, full, used, exact || m === "exact");
    used[i] = false;
    if (ok) return true;
  }
  return false;
}

export function namesSimilar(displayName: string, fullName: string): boolean {
  const shown = nameWords(displayName);
  const full = words(fullName);
  if (shown.length === 0 || full.length === 0) return false;
  if (shown.length === 1) return shown[0].length > 1 && shown[0] === full[0];
  if (shown.length > full.length) return false;
  return assign(shown, full, full.map(() => false), false);
}

/** Whether the name occurs in the text as whole words. */
export function containsName(text: string, name: string): boolean {
  const needle = words(name).join(" ");
  if (needle === "") return false;
  return ` ${words(text).join(" ")} `.includes(` ${needle} `);
}
