// Web Locks のうち、使う性質だけを持つ偽物: 取れなければ (ifAvailable) null を渡す・callback が終わる (reject を含む) まで持つ・
// callback は同期では呼ばれない・再入できない。
export function fakeLocks() {
  const held = new Set<string>();
  return {
    held,
    names: [] as string[],
    async request<T>(name: string, options: { ifAvailable: true }, callback: (lock: object | null) => Promise<T>): Promise<T> {
      if (options?.ifAvailable !== true) throw new Error('待つ取り方は使わない');
      this.names.push(name);
      await Promise.resolve();
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({ name }); } finally { held.delete(name); }
    },
  };
}
export function installLocks(value: unknown) {
  Object.defineProperty(window.navigator, 'locks', { configurable: true, value });
}
