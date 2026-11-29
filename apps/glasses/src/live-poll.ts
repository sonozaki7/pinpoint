/** Single flight per visible Live screen. Leaving aborts the fetch and invalidates late answers. */
export class LivePoll {
  private active: string | null = null;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly poll: (key: string, signal: AbortSignal) => Promise<void>, private readonly delay = 2_000) {}

  setKey(key: string | null) {
    if (key === this.active) return;
    this.active = key;
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (key === null) return;
    const controller = new AbortController();
    this.controller = controller;
    const work = async () => {
      if (controller.signal.aborted) return;
      try {
        await this.poll(key, controller.signal);
      } finally {
        if (!controller.signal.aborted) this.timer = setTimeout(() => void work(), this.delay);
      }
    };
    void work();
  }
}
