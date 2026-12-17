import { describe, expect, it } from 'vitest';

import { createSseUsageTap, type TokenUsageCounts } from './sse.js';

describe('sse', () => {
  it('forwards bytes immediately and captures final usageMetadata across split chunks', async () => {
    let captured: TokenUsageCounts | undefined;
    const tap = createSseUsageTap((usage) => {
      captured = usage;
    });

    const encoder = new TextEncoder();
    const ssePayload = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}]}}]}',
      '',
      'data: {"candidates":[{"content":{"parts":[{"text":" world"}]}}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":35,"thoughtsTokenCount":15,"cachedContentTokenCount":40}}',
      '',
      'data: [DONE]',
      '',
    ].join('\u000d\u000a');

    const writer = tap.writable.getWriter();
    const reader = tap.readable.getReader();

    const chunksPromise = (async () => {
      const received: Uint8Array[] = [];
      while (true) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        received.push(result.value);
      }
      return Buffer.concat(received).toString('utf8');
    })();

    // Split arbitrarily mid-JSON
    const bytes = encoder.encode(ssePayload);
    const midpoint = Math.floor(bytes.length / 2);
    await writer.write(bytes.subarray(0, midpoint));
    await writer.write(bytes.subarray(midpoint));
    await writer.close();

    const output = await chunksPromise;
    expect(output).toBe(ssePayload);
    expect(captured).toEqual({
      promptTokens: 120,
      candidatesTokens: 35,
      thoughtsTokens: 15,
      cachedTokens: 40,
    });
  });
});
