// for lookups we can live without: note the error and use the fallback
export function softly(errors) {
    return (p, what, fallback) => p.catch((e) => {
        errors.push(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
        return fallback;
    });
}
