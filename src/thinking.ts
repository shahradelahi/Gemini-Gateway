export type HighDemandThinkingMode = 'auto' | 'always' | 'off';

export type LowestThinkingSetting =
  | { readonly kind: 'level'; readonly level: 'MINIMAL' | 'LOW' }
  | { readonly kind: 'budget'; readonly budget: 0 | 128 };

export interface ApplyThinkingResult {
  readonly changed: boolean;
  readonly body: unknown;
  readonly applied?: LowestThinkingSetting;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseHighDemandThinkingMode(raw?: string): HighDemandThinkingMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === 'auto') {
    return 'auto';
  }
  if (normalized === 'always' || normalized === 'off') {
    return normalized;
  }
  throw new Error(
    `Invalid high-demand thinking mode "${raw}". Expected "auto", "always", or "off".`
  );
}

export function isGenerationEndpoint(pathname: string): boolean {
  return /\/models\/[^/:]+:(?:generateContent|streamGenerateContent)$/.test(pathname);
}

export function isHighDemandError(statusCode: number, bodyText = ''): boolean {
  if (statusCode === 503) {
    return true;
  }
  if (statusCode >= 500 && statusCode <= 504) {
    return /high demand|overloaded|capacity|temporarily unavailable/i.test(bodyText);
  }
  return false;
}

export function isThinkingValidationError(statusCode: number, bodyText: string): boolean {
  if (statusCode !== 400) {
    return false;
  }
  return /thinking_?level|thinking_?budget|thinking_?config|ThinkingConfig/i.test(bodyText);
}

export function resolveLowestThinkingSetting(rawModel: string): LowestThinkingSetting | undefined {
  const model = rawModel
    .trim()
    .toLowerCase()
    .replace(/^models\//, '');
  if (
    !model.startsWith('gemini-') ||
    model.includes('embedding') ||
    model.includes('-tts') ||
    model.includes('-live') ||
    model.includes('native-audio') ||
    model.startsWith('gemini-1.') ||
    model.startsWith('gemini-2.0-') ||
    model.startsWith('gemini-2.5-flash-image')
  ) {
    return undefined;
  }

  if (model.startsWith('gemini-2.5-')) {
    if (model.startsWith('gemini-2.5-pro')) {
      return { kind: 'budget', budget: 128 };
    }
    return { kind: 'budget', budget: 0 };
  }

  if (
    model.startsWith('gemini-3-flash') ||
    model.startsWith('gemini-3.1-flash-lite') ||
    model.startsWith('gemini-3.5-flash') ||
    model.startsWith('gemini-3.6-flash') ||
    model.startsWith('gemini-nano-banana-3') ||
    model.startsWith('gemini-robotics-er-2')
  ) {
    return { kind: 'level', level: 'MINIMAL' };
  }

  if (/^gemini-[3-9]\d*(?:\.\d+)?(?:-|$)/.test(model)) {
    return { kind: 'level', level: 'LOW' };
  }

  return undefined;
}

function hasThinkingFields(config: unknown): boolean {
  if (!isRecord(config)) {
    return false;
  }
  return (
    (config['thinkingLevel'] !== undefined && config['thinkingLevel'] !== null) ||
    (config['thinking_level'] !== undefined && config['thinking_level'] !== null) ||
    (config['thinkingBudget'] !== undefined && config['thinkingBudget'] !== null) ||
    (config['thinking_budget'] !== undefined && config['thinking_budget'] !== null)
  );
}

export function hasExplicitThinkingConfig(bodyJson: unknown): boolean {
  if (!isRecord(bodyJson)) {
    return false;
  }

  const camelGen = bodyJson['generationConfig'];
  if (isRecord(camelGen)) {
    if (
      hasThinkingFields(camelGen['thinkingConfig']) ||
      hasThinkingFields(camelGen['thinking_config'])
    ) {
      return true;
    }
  }

  const snakeGen = bodyJson['generation_config'];
  if (isRecord(snakeGen)) {
    if (
      hasThinkingFields(snakeGen['thinkingConfig']) ||
      hasThinkingFields(snakeGen['thinking_config'])
    ) {
      return true;
    }
  }

  return false;
}

export function applyLowestThinkingIfUnset(bodyJson: unknown, model: string): ApplyThinkingResult {
  if (!isRecord(bodyJson) || hasExplicitThinkingConfig(bodyJson)) {
    return { changed: false, body: bodyJson };
  }

  const setting = resolveLowestThinkingSetting(model);
  if (!setting) {
    return { changed: false, body: bodyJson };
  }

  const useSnakeCase =
    bodyJson['generation_config'] !== undefined && bodyJson['generationConfig'] === undefined;

  if (useSnakeCase) {
    const existingGen = isRecord(bodyJson['generation_config'])
      ? bodyJson['generation_config']
      : {};
    const existingThinking = isRecord(existingGen['thinking_config'])
      ? existingGen['thinking_config']
      : {};

    const nextThinking: Record<string, unknown> = { ...existingThinking };
    if (setting.kind === 'level') {
      nextThinking['thinking_level'] = setting.level;
    } else {
      nextThinking['thinking_budget'] = setting.budget;
    }

    return {
      changed: true,
      applied: setting,
      body: {
        ...bodyJson,
        generation_config: {
          ...existingGen,
          thinking_config: nextThinking,
        },
      },
    };
  }

  const existingGen = isRecord(bodyJson['generationConfig']) ? bodyJson['generationConfig'] : {};
  const existingThinking = isRecord(existingGen['thinkingConfig'])
    ? existingGen['thinkingConfig']
    : {};

  const nextThinking: Record<string, unknown> = { ...existingThinking };
  if (setting.kind === 'level') {
    nextThinking['thinkingLevel'] = setting.level;
  } else {
    nextThinking['thinkingBudget'] = setting.budget;
  }

  return {
    changed: true,
    applied: setting,
    body: {
      ...bodyJson,
      generationConfig: {
        ...existingGen,
        thinkingConfig: nextThinking,
      },
    },
  };
}
