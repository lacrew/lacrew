/**
 * What `lacrew propose` prints for the intent id.
 *
 * EscalationRouter only opens an intent when a spend escalates (ids start at
 * 1). An ALLOW settles in the same transaction and returns 0 as a placeholder,
 * so printing that 0 reads as "intent 0" and clashes with the id the
 * orchestrator reports for the next, escalated spend. Print `null` instead.
 */
export function withIntentIdForVerdict<T extends { intentId: string; verdict: string }>(
  result: T,
): Omit<T, "intentId"> & { intentId: string | null } {
  return { ...result, intentId: result.verdict === "ALLOW" ? null : result.intentId };
}
