// for lookups we can live without: note the error and use the fallback
export function softly(errors: string[]) {
  return <T, F>(p: Promise<T>, what: string, fallback: F): Promise<T | F> =>
    p.catch((e: unknown) => {
      errors.push(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
      return fallback;
    });
}
