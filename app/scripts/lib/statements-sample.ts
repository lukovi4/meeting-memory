// The small sample for `npm run db:extract-statements -- --sample` (and its complement,
// --held-out). `npm run test:statements` reports recall for the sample separately.

/**
 * Small sample of 10 recordings with no Acme meetings: varied meeting kinds and
 * languages, one noisy recording, one pair of copies, one long recording (several windows).
 *   R075 + R076 — client meeting, en, pair of copies; R076 noisy
 *   R031 — client meeting, de
 *   R054 — interview, es
 *   R020 — interview, ru
 *   R116 — interview, en (candidate shown under a device name)
 *   R064 — internal, ru
 *   R061 — internal, en, 316 turns (several windows)
 *   R122 — one-on-one with a protected person, en
 *   R012 — other, en
 */
export const SAMPLE_RECORDINGS = ["R075", "R076", "R031", "R054", "R020", "R116", "R064", "R061", "R122", "R012"] as const;
