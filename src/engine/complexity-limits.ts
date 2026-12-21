// A depth above 25 or more than 50,000 nodes is too complex. The TOO_COMPLEX message names both
// numbers, so the two change together. The paste parser checks the same limits, and this module
// imports nothing, so the parser can reach it from the browser.
export const DEFAULT_COMPLEXITY_LIMITS = { maxDepth: 25, maxNodes: 50_000 };
