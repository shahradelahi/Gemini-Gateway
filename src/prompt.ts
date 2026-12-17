import { createInterface } from 'node:readline/promises';

export async function readStdinTrimmed(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

export async function promptLine(question: string, defaultValue?: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const suffix = defaultValue !== undefined ? ` [${defaultValue}]` : '';
    const answer = await rl.question(`${question}${suffix}: `);
    const trimmed = answer.trim();
    return trimmed || defaultValue || '';
  } finally {
    rl.close();
  }
}

export async function promptSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      const answer = await rl.question(`${question}: `);
      return answer.trim();
    } finally {
      rl.close();
    }
  }

  return await new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    stderr.write(`${question}: `);

    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    let value = '';

    const cleanup = (): void => {
      stdin.off('data', onData);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };

    const onData = (data: Buffer | string): void => {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          stderr.write('\u000a');
          reject(new Error('Prompt cancelled'));
          return;
        }
        if (ch === '\u000d' || ch === '\u000a') {
          cleanup();
          stderr.write('\u000a');
          resolve(value.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\u0008') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stderr.write('\u0008 \u0008');
          }
          continue;
        }
        value += ch;
        stderr.write('*');
      }
    };

    stdin.on('data', onData);
  });
}
