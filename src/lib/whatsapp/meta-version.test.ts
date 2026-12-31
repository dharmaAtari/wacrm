import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_META_API_VERSION,
  metaApiBase,
  metaApiVersion,
} from './meta-version';

describe('metaApiVersion', () => {
  it('uses the default when the variable is unset or empty', () => {
    expect(metaApiVersion(undefined)).toBe(DEFAULT_META_API_VERSION);
    expect(metaApiVersion('')).toBe(DEFAULT_META_API_VERSION);
  });

  it('accepts a vNN.N override', () => {
    expect(metaApiVersion(' v25.0 ')).toBe('v25.0');
    expect(metaApiBase('v25.0')).toBe('https://graph.facebook.com/v25.0');
  });

  it('falls back to the default on a malformed value', () => {
    expect(metaApiVersion('25')).toBe(DEFAULT_META_API_VERSION);
    expect(metaApiVersion('v25.0/../x')).toBe(DEFAULT_META_API_VERSION);
  });
});

describe('metaApiBase', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses v25.0 when META_API_VERSION is not set', () => {
    vi.stubEnv('META_API_VERSION', undefined);
    expect(metaApiBase()).toBe('https://graph.facebook.com/v25.0');
  });

  it('lets META_API_VERSION override the default', () => {
    vi.stubEnv('META_API_VERSION', 'v24.0');
    expect(metaApiBase()).toBe('https://graph.facebook.com/v24.0');
  });

  it('uses v25.0 when META_API_VERSION is malformed', () => {
    vi.stubEnv('META_API_VERSION', '24');
    expect(metaApiBase()).toBe('https://graph.facebook.com/v25.0');
  });
});
