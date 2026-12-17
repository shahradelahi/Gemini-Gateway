import { describe, expect, it } from 'vitest';

import {
  applyLowestThinkingIfUnset,
  hasExplicitThinkingConfig,
  isGenerationEndpoint,
  isHighDemandError,
  isThinkingValidationError,
  parseHighDemandThinkingMode,
  resolveLowestThinkingSetting,
} from './thinking.js';

describe('thinking', () => {
  it('parses high-demand thinking modes and rejects invalid values', () => {
    expect(parseHighDemandThinkingMode(undefined)).toBe('auto');
    expect(parseHighDemandThinkingMode('')).toBe('auto');
    expect(parseHighDemandThinkingMode('AUTO')).toBe('auto');
    expect(parseHighDemandThinkingMode('always')).toBe('always');
    expect(parseHighDemandThinkingMode('off')).toBe('off');
    expect(() => parseHighDemandThinkingMode('invalid')).toThrow(
      /Invalid high-demand thinking mode/
    );
  });

  it('resolves model-safe lowest thinking settings across Gemini generations', () => {
    expect(resolveLowestThinkingSetting('gemini-2.5-pro')).toEqual({
      kind: 'budget',
      budget: 128,
    });
    expect(resolveLowestThinkingSetting('gemini-2.5-flash')).toEqual({
      kind: 'budget',
      budget: 0,
    });
    expect(resolveLowestThinkingSetting('gemini-3-flash-preview')).toEqual({
      kind: 'level',
      level: 'MINIMAL',
    });
    expect(resolveLowestThinkingSetting('gemini-3.5-flash-lite')).toEqual({
      kind: 'level',
      level: 'MINIMAL',
    });
    expect(resolveLowestThinkingSetting('gemini-3.8-flash')).toEqual({
      kind: 'level',
      level: 'LOW',
    });
    expect(resolveLowestThinkingSetting('gemini-3.1-pro-preview')).toEqual({
      kind: 'level',
      level: 'LOW',
    });
    expect(resolveLowestThinkingSetting('gemini-4-argon')).toEqual({
      kind: 'level',
      level: 'LOW',
    });
    expect(resolveLowestThinkingSetting('gemini-2.0-flash')).toBeUndefined();
    expect(resolveLowestThinkingSetting('gemini-2.5-flash-tts')).toBeUndefined();
    expect(resolveLowestThinkingSetting('gemini-embedding-001')).toBeUndefined();
  });

  it('does not overwrite explicit thinkingLevel or thinkingBudget (camelCase or snake_case)', () => {
    const explicitCamel = {
      contents: [],
      generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
    };
    expect(hasExplicitThinkingConfig(explicitCamel)).toBe(true);
    expect(applyLowestThinkingIfUnset(explicitCamel, 'gemini-3.8-flash').changed).toBe(false);

    const explicitSnake = {
      contents: [],
      generation_config: { thinking_config: { thinking_budget: 2048 } },
    };
    expect(hasExplicitThinkingConfig(explicitSnake)).toBe(true);
    expect(applyLowestThinkingIfUnset(explicitSnake, 'gemini-2.5-flash').changed).toBe(false);

    const explicitZero = {
      contents: [],
      generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
    };
    expect(hasExplicitThinkingConfig(explicitZero)).toBe(true);
    expect(applyLowestThinkingIfUnset(explicitZero, 'gemini-2.5-flash').changed).toBe(false);
  });

  it('injects lowest setting while preserving camelCase or snake_case generationConfig', () => {
    const camel = applyLowestThinkingIfUnset(
      {
        contents: [],
        generationConfig: { temperature: 0.2, thinkingConfig: { includeThoughts: true } },
      },
      'gemini-3.8-flash'
    );
    expect(camel.changed).toBe(true);
    expect(camel.body).toEqual({
      contents: [],
      generationConfig: {
        temperature: 0.2,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' },
      },
    });

    const snake = applyLowestThinkingIfUnset(
      { contents: [], generation_config: { temperature: 0.2 } },
      'gemini-2.5-pro'
    );
    expect(snake.changed).toBe(true);
    expect(snake.body).toEqual({
      contents: [],
      generation_config: {
        temperature: 0.2,
        thinking_config: { thinking_budget: 128 },
      },
    });
  });

  it('matches only generation endpoints and detects high-demand or thinking errors', () => {
    expect(isGenerationEndpoint('/v1beta/models/gemini-3.8-flash:generateContent')).toBe(true);
    expect(isGenerationEndpoint('/v1beta/models/gemini-3.8-flash:streamGenerateContent')).toBe(
      true
    );
    expect(isGenerationEndpoint('/v1beta/models/gemini-3.8-flash:countTokens')).toBe(false);

    expect(isHighDemandError(503)).toBe(true);
    expect(isHighDemandError(500, 'Model is currently experiencing high demand.')).toBe(true);
    expect(isHighDemandError(500, 'Internal server error')).toBe(false);
    expect(isHighDemandError(429, 'high demand')).toBe(false);

    expect(isThinkingValidationError(400, 'Invalid thinking_budget for model')).toBe(true);
    expect(isThinkingValidationError(400, 'Invalid JSON payload')).toBe(false);
    expect(isThinkingValidationError(500, 'thinkingLevel')).toBe(false);
  });
});
