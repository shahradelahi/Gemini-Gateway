export interface TokenUsageCounts {
  readonly promptTokens: number;
  readonly candidatesTokens: number;
  readonly thoughtsTokens: number;
  readonly cachedTokens: number;
}

const MAX_LINE_BUFFER_BYTES = 1_048_576; // 1 MiB safety cap per line

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

export function extractUsageMetadata(payload: unknown): TokenUsageCounts | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const meta = payload['usageMetadata'];
  if (!isRecord(meta)) {
    return undefined;
  }

  return {
    promptTokens: toNonNegativeInt(meta['promptTokenCount']),
    candidatesTokens: toNonNegativeInt(meta['candidatesTokenCount']),
    thoughtsTokens: toNonNegativeInt(meta['thoughtsTokenCount']),
    cachedTokens: toNonNegativeInt(meta['cachedContentTokenCount']),
  };
}

export function createSseUsageTap(
  onComplete: (usage: TokenUsageCounts) => void
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let oversizedLine = false;
  let latestUsage: TokenUsageCounts = {
    promptTokens: 0,
    candidatesTokens: 0,
    thoughtsTokens: 0,
    cachedTokens: 0,
  };

  function processLine(line: string): void {
    const trimmed = line.endsWith('\u000d') ? line.slice(0, -1) : line;
    if (!trimmed.startsWith('data:')) {
      return;
    }

    const jsonText = trimmed.slice(5).trim();
    if (!jsonText || jsonText === '[DONE]') {
      return;
    }

    try {
      const parsed: unknown = JSON.parse(jsonText);
      const usage = extractUsageMetadata(parsed);
      if (usage) {
        latestUsage = usage;
      }
    } catch {
      // Ignore partial or non-JSON SSE data payloads.
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);

      const text = decoder.decode(chunk, { stream: true });
      if (oversizedLine) {
        const nlIdx = text.indexOf('\u000a');
        if (nlIdx === -1) {
          return;
        }
        oversizedLine = false;
        lineBuffer = text.slice(nlIdx + 1);
      } else {
        lineBuffer += text;
      }

      let newlineIdx = lineBuffer.indexOf('\u000a');
      while (newlineIdx !== -1) {
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = lineBuffer.indexOf('\u000a');
      }

      if (lineBuffer.length > MAX_LINE_BUFFER_BYTES) {
        lineBuffer = '';
        oversizedLine = true;
      }
    },

    flush() {
      const trailing = decoder.decode();
      if (!oversizedLine && (lineBuffer.length > 0 || trailing.length > 0)) {
        processLine(lineBuffer + trailing);
      }
      lineBuffer = '';
      onComplete(latestUsage);
    },
  });
}
