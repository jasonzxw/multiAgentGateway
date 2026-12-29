/**
 * Per-chat serial execution queue preventing concurrent race conditions
 * (e.g., two messages arriving within milliseconds from creating duplicate threads).
 */
export class ChatSerialQueue {
  constructor() {
    this.chains = new Map();
  }

  enqueue(chatKey, taskFn) {
    const key = String(chatKey || 'default');
    const prev = this.chains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => taskFn());
    const tracked = next
      .catch(() => {})
      .finally(() => {
        if (this.chains.get(key) === tracked) {
          this.chains.delete(key);
        }
      });
    this.chains.set(key, tracked);
    return next;
  }
}

/**
 * Per-chat short-window message coalescer.
 * Combines rapid-fire text + image/file messages (e.g. text followed by 1-2 screenshots
 * within 1.5s in WeChat) into a single combined turn before passing into `ChatSerialQueue`.
 * Slash commands bypass buffering and flush immediately.
 */
export class ChatMessageCoalescer {
  constructor({ windowMs = 1500, onFlush, queue = new ChatSerialQueue() } = {}) {
    this.windowMs = windowMs;
    this.onFlush = onFlush;
    this.queue = queue;
    this.pending = new Map();
  }

  isImmediateCommand(text) {
    const trimmed = String(text || '').trim();
    return /^\/[a-zA-Z0-9_\u4e00-\u9fa5-]+/.test(trimmed) || /^新对话(?:\s|$)/.test(trimmed);
  }

  push(chatKey, item) {
    const key = String(chatKey || 'default');
    const bypass = this.windowMs <= 0 || this.isImmediateCommand(item?.text);

    if (bypass) {
      // Flush any earlier buffered items first so ordering is strictly preserved
      this.flushNow(key);
      return this.queue.enqueue(key, () => this.onFlush([item]));
    }

    let bucket = this.pending.get(key);
    if (!bucket) {
      bucket = { items: [], timer: null, resolvers: [] };
      this.pending.set(key, bucket);
    }
    bucket.items.push(item);

    if (bucket.timer) {
      clearTimeout(bucket.timer);
    }

    return new Promise((resolve, reject) => {
      bucket.resolvers.push({ resolve, reject });
      bucket.timer = setTimeout(() => {
        this.flushNow(key);
      }, this.windowMs);
    });
  }

  flushNow(chatKey) {
    const key = String(chatKey || 'default');
    const bucket = this.pending.get(key);
    if (!bucket) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    this.pending.delete(key);

    const items = bucket.items;
    const resolvers = bucket.resolvers;
    this.queue
      .enqueue(key, () => this.onFlush(items))
      .then((res) => {
        for (const r of resolvers) r.resolve(res);
      })
      .catch((err) => {
        for (const r of resolvers) r.reject(err);
      });
  }

  dispose() {
    for (const bucket of this.pending.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.pending.clear();
  }
}
