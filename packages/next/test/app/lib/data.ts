import { unstable_cache } from 'next/cache';

// 0.32.4: the two caches Next.js has besides fetch's.
export const getCategories = unstable_cache(async function getCategories() {
  const r = await fetch(`${process.env.UPSTREAM}/products`, { cache: 'no-store' });
  return (await r.json()) as string[];
}, ['categories'], { revalidate: 60, tags: ['categories'] });

export async function getFeatured(limit: number) {
  'use cache';
  const r = await fetch(`${process.env.UPSTREAM}/products`, { cache: 'no-store' });
  return ((await r.json()) as string[]).slice(0, limit);
}
