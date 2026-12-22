// Loopback ports for tests, picked explicitly: some machines refuse loopback
// connections to part of the ephemeral range, so port 0 is not an option.
let next = 52_000 + Math.floor(Math.random() * 7_000);

export async function listenOnTestPort(listen: (port: number) => Promise<number>): Promise<number> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    next = next >= 60_000 ? 52_000 : next + 1 + Math.floor(Math.random() * 50);
    try {
      return await listen(next);
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw lastError;
}
