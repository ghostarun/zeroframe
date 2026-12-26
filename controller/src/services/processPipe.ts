import net from 'node:net';

/** Only the ZeroFrame window program sets this. Without it everything asks `tasklist`, as before. */
export const PROCESS_PIPE_ENV = 'ZEROFRAME_PROCESS_PIPE';
const TIMEOUT_MS = 1_500;
const END = '\n.\n';

function readOnce(name: string): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(`\\\\.\\pipe\\${name}`);
    const done = (answer: string | null): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => done(null), TIMEOUT_MS);
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      // Looked for in the last bytes only; the end mark may be cut in two.
      const tail = Buffer.concat(chunks.slice(-3)).subarray(-END.length).toString('latin1');
      if (tail === END) done(Buffer.concat(chunks).toString('utf8').slice(0, -END.length + 1));
    });
    socket.on('error', () => done(null));
    socket.on('close', () => done(null));
  });
}

let inFlight: Promise<string | null> | null = null;

async function read(name: string): Promise<string | null> {
  // Between two answers the pipe can be missing for a moment.
  const csv = (await readOnce(name)) ?? (await readOnce(name));
  // A list without this very program is not the truth.
  return csv?.includes(`,"${process.pid}",`) ? csv : null;
}

/**
 * All running programs as `"name.exe","pid","","session"` lines from the ZeroFrame window program, which starts and
 * opens nothing for it. Null when there is no such program or it gave no good answer: ask Windows another way then.
 */
export function readProcessPipe(): Promise<string | null> {
  const name = process.env[PROCESS_PIPE_ENV];
  if (!name || process.platform !== 'win32') return Promise.resolve(null);
  inFlight ??= read(name).finally(() => {
    inFlight = null;
  });
  return inFlight;
}
