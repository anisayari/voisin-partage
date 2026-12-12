// Count all selections, including those added while a previous batch is paused.
// One promise gates both fresh blocks and retries. Never abort an in-flight
// request: the host may already have committed its bytes.
export class SendQueue {
  #remaining = 0;
  #gate;
  #onChange;

  constructor(onChange) {
    this.#onChange = onChange;
  }

  get remaining() { return this.#remaining; }
  get paused() { return Boolean(this.#gate); }

  add(count) {
    if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('Expected a positive file count.');
    this.#remaining += count;
    this.#onChange(this);
  }

  finish() {
    if (!this.#remaining) throw new Error('No file is pending.');
    this.#remaining--;
    if (!this.#remaining) this.#release();
    this.#onChange(this);
  }

  pause() {
    if (!this.#remaining || this.paused) return;
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    this.#gate = { promise, release };
    this.#onChange(this);
  }

  #release() {
    this.#gate?.release();
    this.#gate = undefined;
  }

  resume() {
    if (!this.paused) return;
    this.#release();
    this.#onChange(this);
  }

  async ready() {
    // A second pause can happen before a resumed sender gets the next turn.
    while (this.#gate) await this.#gate.promise;
  }
}
