// Timings: where a turn's wall time went, as one line on stderr when the turn ends.
//
// A person waits from the moment they send a message to the moment the answer lands, and
// most of what fills that wait happens in this process before the model is asked anything:
// credentials, clones, the harness's server, its MCP servers. The line names each phase and
// how long it took, so an operator reading the task log can see which one to blame.

/**
 * Timings records named marks. The clock starts when this process did (performance.now()
 * counts from there), so the first mark includes Node loading this module.
 */
export class Timings {
  private last: number;
  private readonly marks: [string, number][] = [];

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly start = 0,
  ) {
    this.last = start;
  }

  /** mark records that the phase called name ended now. */
  mark(name: string): void {
    const t = this.now();
    this.marks.push([name, t - this.last]);
    this.last = t;
  }

  /** line is every phase in order, each with its own duration, and the total. */
  line(): string {
    const parts = this.marks.map(([name, ms]) => `${name}=${Math.round(ms)}ms`);
    parts.push(`total=${Math.round(this.last - this.start)}ms`);
    return `timings: ${parts.join(" ")}`;
  }
}
