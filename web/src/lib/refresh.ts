/**
 * Coordinates dashboard refreshes so at most one read runs at a time. A
 * request that arrives while a refresh is running marks a rerun; older
 * results are ignored once a newer request has started.
 */
export interface RefreshTicket {
  run: boolean;
  /** Generation of the latest request; use with isCurrent(). */
  generation: number;
}

export class RefreshCoordinator {
  private inFlight = false;
  private rerun = false;
  private generation = 0;

  get running(): boolean {
    return this.inFlight;
  }

  begin(): RefreshTicket {
    this.generation += 1;
    if (this.inFlight) {
      this.rerun = true;
      return { run: false, generation: this.generation };
    }
    this.inFlight = true;
    return { run: true, generation: this.generation };
  }

  /** True while this run's result is still the one the UI should apply. */
  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  /**
   * Release the in-flight slot. Returns true when another run was requested
   * or this run was superseded, so the caller should start the next refresh.
   */
  finish(generation: number): boolean {
    this.inFlight = false;
    const shouldRerun = this.rerun || generation !== this.generation;
    this.rerun = false;
    return shouldRerun;
  }
}

/** Give up on a read that does not answer in time, so the page can say so. */
export async function within<T>(
  work: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out after ${ms / 1_000} seconds.`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
