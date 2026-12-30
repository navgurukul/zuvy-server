import { ByteLruCache } from './test-files.cache';

describe('ByteLruCache', () => {
  const sized = (max: number) => new ByteLruCache<string>(max, (s) => s.length);

  it('evicts the least recently used entries past the byte limit', () => {
    const cache = sized(10);
    cache.set('a', 'xxxx');
    cache.set('b', 'yyyy');
    expect(cache.get('a')).toBe('xxxx'); // a is now the most recent
    cache.set('c', 'zzzz'); // 12 bytes: b goes
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('xxxx');
    expect(cache.get('c')).toBe('zzzz');
    expect(cache.bytes).toBe(8);
  });

  it('replaces an entry and keeps the byte count right', () => {
    const cache = sized(10);
    cache.set('a', 'xxxx');
    cache.set('a', 'xx');
    expect(cache.bytes).toBe(2);
    expect(cache.size).toBe(1);
  });

  it('does not keep a value larger than the whole cache', () => {
    const cache = sized(3);
    cache.set('a', 'xx');
    cache.set('big', 'xxxx');
    expect(cache.get('big')).toBeUndefined();
    expect(cache.get('a')).toBe('xx');
  });

  it('shares one load between concurrent misses, then serves from memory', async () => {
    const cache = sized(100);
    let loads = 0;
    let release: (v: string) => void;
    const load = () => {
      loads++;
      return new Promise<string>((resolve) => (release = resolve));
    };
    const first = cache.getOrLoad('k', load);
    const second = cache.getOrLoad('k', load);
    release('value');
    expect(await Promise.all([first, second])).toEqual(['value', 'value']);
    expect(await cache.getOrLoad('k', load)).toBe('value');
    expect(loads).toBe(1);
  });

  it('does not cache a failed load', async () => {
    const cache = sized(100);
    await expect(
      cache.getOrLoad('k', () => Promise.reject(new Error('S3 down'))),
    ).rejects.toThrow('S3 down');
    expect(await cache.getOrLoad('k', async () => 'ok')).toBe('ok');
  });
});
