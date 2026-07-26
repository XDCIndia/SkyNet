import { describe, it, expect, vi, afterEach } from 'vitest';
import { clientLogger } from '@/lib/client-logger';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('clientLogger (#380)', () => {
  it('emits debug logs outside production', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    clientLogger.debug('debug message');
    expect(spy).toHaveBeenCalledWith('debug message');
  });

  it('silences debug logs in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_DEBUG_LOGS', '');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    clientLogger.debug('debug message');
    clientLogger.info('info message');
    expect(logSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it('allows debug logs in production when NEXT_PUBLIC_DEBUG_LOGS=true', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_DEBUG_LOGS', 'true');
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    clientLogger.debug('debug message');
    expect(spy).toHaveBeenCalledWith('debug message');
  });

  it('always emits warnings and errors, even in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_DEBUG_LOGS', '');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    clientLogger.warn('warn message');
    clientLogger.error('error message');
    expect(warnSpy).toHaveBeenCalledWith('warn message');
    expect(errorSpy).toHaveBeenCalledWith('error message');
  });
});
