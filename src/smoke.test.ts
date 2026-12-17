import { describe, expect, it } from 'vitest';

import { GATEWAY_VERSION } from './version.js';

describe('smoke', () => {
  it('exports GATEWAY_VERSION', () => {
    expect(GATEWAY_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
