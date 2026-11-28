/**
 * Human-readable one-liner for any thrown value. Needed because Node 20 dual-stack connects
 * (`localhost` -> ::1 and 127.0.0.1) fail with an AggregateError whose own message is EMPTY;
 * the useful text ("connect ECONNREFUSED 127.0.0.1:5672") is only on the inner errors.
 */
export function errorSummary(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) {
    return [...new Set(err.errors.map(errorSummary))].join('; ');
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return err.message || code || err.name;
  }
  return String(err);
}
