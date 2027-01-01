// A network that can be taken away from the test's browser, as Wi-Fi goes: a proxy every connection goes through.

import net from "node:net";

export class Network {
  /** "cut": connections break, and none is made; "still": nothing passes, and what was sent meanwhile arrives after. */
  private state: "up" | "cut" | "still" = "up";
  private readonly sockets = new Set<net.Socket>();
  private readonly server = net.createServer((c) => this.connect(c));

  /** Starts it; returns the browser's arguments. */
  async start(): Promise<string[]> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.server.unref();
    return [`--proxy-server=http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}`, "--disable-quic"];
  }

  down(how: "cut" | "still"): void {
    this.state = how;
    if (how === "cut") for (const s of this.sockets) s.destroy();
  }

  up(): void {
    this.state = "up";
  }

  private async passing(): Promise<void> {
    while (this.state === "still") await new Promise((r) => setTimeout(r, 50));
  }

  private keep(s: net.Socket): void {
    this.sockets.add(s);
    s.on("close", () => this.sockets.delete(s)).on("error", () => s.destroy());
  }

  private connect(client: net.Socket): void {
    this.keep(client);
    if (this.state === "cut") return void client.destroy();
    client.once("data", async (head) => {
      const to = head.toString("latin1").match(/^CONNECT ([^:]+):(\d+)/);
      await this.passing();
      if (!to || client.destroyed) return void client.destroy();
      const remote = net.connect(Number(to[2]), to[1], () => client.write("HTTP/1.1 200 OK\r\n\r\n"));
      this.keep(remote);
      remote.on("close", () => client.destroy());
      client.on("close", () => remote.destroy());
      for (const [from, into] of [[client, remote], [remote, client]]) {
        from.on("data", async (part: Buffer) => {
          from.pause();
          await this.passing();
          if (!into.destroyed) into.write(part);
          from.resume();
        });
      }
    });
  }
}
