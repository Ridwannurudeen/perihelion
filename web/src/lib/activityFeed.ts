import { extractErrorMessage } from "./errors";
import type { ActivityQuery, ActivityResult } from "./events";

export interface ActivityFeedState {
  queryKey: string | null;
  result: ActivityResult | null;
  loading: boolean;
  error: string | null;
}

export type ActivityLoader = (query: ActivityQuery) => Promise<ActivityResult>;

/**
 * Single-flight activity scanner. Identical queries coalesce into one queued
 * rerun while a scan is active, the previous successful result is retained
 * across refreshes, and only a changed query identity invalidates it.
 */
export class ActivityFeed {
  private state: ActivityFeedState = {
    queryKey: null,
    result: null,
    loading: false,
    error: null,
  };
  private active = false;
  private queued: { query: ActivityQuery; key: string } | null = null;
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly load: ActivityLoader,
    private readonly onChange: (state: ActivityFeedState) => void,
  ) {}

  getState(): ActivityFeedState {
    return this.state;
  }

  request(query: ActivityQuery, key: string): void {
    if (this.disposed) return;
    if (key !== this.state.queryKey) {
      this.generation += 1;
      this.state = { queryKey: key, result: null, loading: true, error: null };
      this.onChange(this.state);
    } else {
      this.state = { ...this.state, loading: true };
      this.onChange(this.state);
    }
    if (this.active) {
      this.queued = { query, key };
      return;
    }
    this.start(query, key);
  }

  dispose(): void {
    this.disposed = true;
    this.queued = null;
    this.generation += 1;
  }

  private start(query: ActivityQuery, key: string): void {
    this.active = true;
    if (!this.state.loading) {
      this.state = { ...this.state, loading: true };
      this.onChange(this.state);
    }
    const generation = this.generation;
    this.load(query)
      .then((result) => {
        if (this.disposed || generation !== this.generation) return;
        this.state = {
          queryKey: key,
          result,
          loading: false,
          error: null,
        };
        this.onChange(this.state);
      })
      .catch((error: unknown) => {
        if (this.disposed || generation !== this.generation) return;
        this.state = {
          ...this.state,
          loading: false,
          error: extractErrorMessage(error),
        };
        this.onChange(this.state);
      })
      .finally(() => {
        this.active = false;
        if (this.disposed) return;
        const next = this.queued;
        this.queued = null;
        if (next) this.start(next.query, next.key);
      });
  }
}
