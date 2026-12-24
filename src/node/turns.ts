const IDLE = 0,
  WAITING = 1,
  RUNNING = 2;
export const TURN_MS = 10;
const DEBT_MS = 30;
const LOCK = 0,
  FREE = 1,
  STATES = 2;

export class Turns {
  private readonly words: Int32Array<SharedArrayBuffer>;
  private readonly served: Float64Array<SharedArrayBuffer>;
  private readonly shares: Float64Array<SharedArrayBuffer>;
  private readonly stops: Int32Array<SharedArrayBuffer>;

  constructor(
    readonly memory: SharedArrayBuffer,
    private readonly slots: number,
  ) {
    this.served = new Float64Array(memory, 0, slots);
    this.shares = new Float64Array(memory, slots * 8, slots);
    this.stops = new Int32Array(memory, slots * 16, slots);
    this.words = new Int32Array(memory, slots * 20, slots + STATES);
  }
  static make(slots: number, cores: number): Turns {
    const turns = new Turns(new SharedArrayBuffer(slots * 24 + STATES * 4), slots);
    turns.words[FREE] = cores;
    return turns;
  }

  private locked<T>(run: () => T): T {
    while (Atomics.compareExchange(this.words, LOCK, 0, 1) !== 0) Atomics.wait(this.words, LOCK, 1, 1);
    try {
      return run();
    } finally {
      Atomics.store(this.words, LOCK, 0);
      Atomics.notify(this.words, LOCK, 1);
    }
  }
  private next(): number {
    let best = -1;
    for (let slot = 0; slot < this.slots; slot++)
      if (this.words[STATES + slot] === WAITING && (best < 0 || this.served[slot] < this.served[best])) best = slot;
    return best;
  }
  private level(slot: number): void {
    let low = Infinity;
    for (let other = 0; other < this.slots; other++)
      if (this.words[STATES + other] !== IDLE) low = Math.min(low, this.served[other]);
    if (low < Infinity) this.served[slot] = Math.min(Math.max(this.served[slot], low), low + DEBT_MS);
  }
  private grant(slot: number): void {
    Atomics.store(this.words, STATES + slot, RUNNING);
    Atomics.notify(this.words, STATES + slot);
  }
  private sleep(slot: number): void {
    while (Atomics.load(this.words, STATES + slot) === WAITING) Atomics.wait(this.words, STATES + slot, WAITING);
  }

  prepare(slot: number, served: number, share: number): void {
    this.served[slot] = served;
    this.shares[slot] = share;
    Atomics.store(this.stops, slot, 0);
  }
  share(slot: number, share: number): void {
    this.shares[slot] = share;
  }
  total(slot: number): number {
    return this.served[slot];
  }
  stop(slot: number): void {
    Atomics.store(this.stops, slot, 1);
  }
  stopped(slot: number): boolean {
    return Atomics.load(this.stops, slot) === 1;
  }

  acquire(slot: number): void {
    this.locked(() => {
      this.level(slot);
      if (this.words[FREE] > 0) {
        this.words[FREE]--;
        Atomics.store(this.words, STATES + slot, RUNNING);
      } else Atomics.store(this.words, STATES + slot, WAITING);
    });
    this.sleep(slot);
  }
  offer(slot: number, usedMs: number): void {
    this.locked(() => {
      this.served[slot] += usedMs / this.shares[slot];
      const next = this.next();
      if (next < 0 || this.served[next] >= this.served[slot]) return;
      Atomics.store(this.words, STATES + slot, WAITING);
      this.grant(next);
    });
    this.sleep(slot);
  }
  release(slot: number, usedMs = 0): void {
    this.locked(() => {
      if (this.words[STATES + slot] !== RUNNING) {
        Atomics.store(this.words, STATES + slot, IDLE);
        return;
      }
      this.served[slot] += usedMs / this.shares[slot];
      Atomics.store(this.words, STATES + slot, IDLE);
      const next = this.next();
      if (next < 0) this.words[FREE]++;
      else this.grant(next);
    });
  }
}
