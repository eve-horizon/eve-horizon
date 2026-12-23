import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAppContext } from '../src/gotrue-client.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('fetchAppContext', () => {
  it('logs that the API refused a project, not the words the visitor put in its place', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ message: 'Project not found: the private words' }, { status: 400 })));
    await expect(fetchAppContext('the private words')).resolves.toBeNull();
    expect(logged.mock.calls).toEqual([['[app-context] API returned', 400]]);
  });
});
