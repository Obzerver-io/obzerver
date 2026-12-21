// ISR: built once, served from Next.js's cache, regenerated in the background after 2 seconds.
export const revalidate = 2;
export default async function Catalog() {
  const r = await fetch(`${process.env.UPSTREAM}/products`, { next: { revalidate: 2 } });
  const items = (await r.json()) as string[];
  return <ul>{items.map((i) => <li key={i}>{i}</li>)}</ul>;
}
