// "None" mode: direct connection, no proxy.
export default {
  name: "none",
  async available() {
    return true;
  },
  async connect(ctx, { reuse } = {}) {
    const eip = ctx.exitIp;
    const ip = await eip({ kind: "direct" }, { timeoutMs: 12000 });
    if (!ip) {
      return { ok: false, message: "Direct connection has no internet access right now." };
    }
    void reuse;
    return { ok: true, ip, message: "Direct connection", channel: { kind: "direct" } };
  },
  async rotate() {
    return { ok: false, message: "Pick a connection mode first — None has no IP to rotate." };
  },
  async stop() {},
};
