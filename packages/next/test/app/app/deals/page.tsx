// Dynamic page with one cached fetch (hit after the first request) and one uncached.
export const dynamic = 'force-dynamic';
export default async function Deals() {
  const cached = await fetch(`${process.env.UPSTREAM}/products`, { cache: 'force-cache' });
  const live = await fetch(`${process.env.UPSTREAM}/stock`, { cache: 'no-store' });
  return <p>{(await cached.json()).length} products, {(await live.json()).left} left</p>;
}
