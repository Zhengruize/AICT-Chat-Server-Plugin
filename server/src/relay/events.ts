export interface Subscriber {
  lastSeq: number;
  send(event: Record<string, unknown>): void;
  end(): void;
}

export class EventBus {
  private subs = new Map<string, Set<Subscriber>>();

  subscribe(requestId: string, sub: Subscriber): () => void {
    let set = this.subs.get(requestId);
    if (!set) {
      set = new Set();
      this.subs.set(requestId, set);
    }
    set.add(sub);
    return () => {
      const current = this.subs.get(requestId);
      if (!current) return;
      current.delete(sub);
      if (current.size === 0) this.subs.delete(requestId);
    };
  }

  publish(requestId: string, event: Record<string, unknown>): void {
    const set = this.subs.get(requestId);
    if (!set) return;
    for (const sub of [...set]) {
      try {
        sub.send(event);
      } catch {
        set.delete(sub);
      }
    }
  }

  complete(requestId: string): void {
    const set = this.subs.get(requestId);
    if (!set) return;
    this.subs.delete(requestId);
    for (const sub of [...set]) {
      try {
        sub.end();
      } catch {
        /* ignore */
      }
    }
  }

  hasSubscribers(requestId: string): boolean {
    const set = this.subs.get(requestId);
    return !!set && set.size > 0;
  }
}
