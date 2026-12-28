import { mapLimit } from './limit.js';
import { toPurl } from './purl.js';
import { decide } from './rules.js';
import { clean } from './sanitize.js';
import { InputError, parseSubject } from './subject.js';
import type { Ecosystem, SourceAdapter, Subject, Verdict } from './types.js';

export interface VerifyOptions {
  /** sites only: the package or repo the site should belong to */
  for?: string;
}

export class TrueOrigin {
  private readonly adapters: ReadonlyMap<Ecosystem, SourceAdapter>;

  constructor(adapters: readonly SourceAdapter[], private readonly now: () => Date = () => new Date()) {
    this.adapters = new Map(adapters.map((a) => [a.ecosystem, a]));
  }

  /** throws InputError on bad input, or the lookup error if a critical lookup (the registry) fails */
  async verify(input: string, opts: VerifyOptions = {}): Promise<Verdict> {
    const subject = withFor(parseSubject(input), opts.for);
    const adapter = this.adapters.get(subject.ecosystem);
    if (!adapter) throw new Error(`No adapter for ${subject.ecosystem}`);

    const facts = await adapter.collect(subject);
    const decision = decide(subject, facts);
    // don't hide partial failures, they can explain a weaker verdict
    for (const e of facts.errors) decision.evidence.push({ check: 'lookup', result: 'warn', detail: clean(e) });

    return {
      schemaVersion: '1',
      input: clean(input, 300),
      subject: toPurl(subject),
      ...decision,
      checkedAt: this.now().toISOString(),
    };
  }

  /** verify() for a list, with shared lookups batched first. never throws, failures come back as Errors */
  /** `onProgress` also gets each result as it lands, for callers that can't wait for all of them */
  async verifyMany(inputs: readonly string[], concurrency = 4, onProgress?: (done: number, total: number, index: number, result: Verdict | Error) => void, opts: VerifyOptions = {}): Promise<(Verdict | Error)[]> {
    const byEcosystem = new Map<Ecosystem, Subject[]>();
    for (const input of inputs) {
      try {
        const s = parseSubject(input);
        const list = byEcosystem.get(s.ecosystem);
        if (list) list.push(s);
        else byEcosystem.set(s.ecosystem, [s]);
      } catch {
        // verify() reports it below
      }
    }
    // a failed prefetch only costs speed, the checks still run
    await Promise.all([...byEcosystem].map(([eco, subjects]) => this.adapters.get(eco)?.prefetch?.(subjects).catch(() => undefined)));

    let done = 0;
    return mapLimit(inputs, concurrency, async (input, i) => {
      const r = await this.verify(input, opts).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
      onProgress?.(++done, inputs.length, i, r);
      return r;
    });
  }
}

function withFor(s: Subject, project: string | undefined): Subject {
  if (!project) return s;
  if (s.ecosystem !== 'site') throw new InputError(`--for only applies to websites, not ${s.input}`);
  return { ...s, for: project };
}
