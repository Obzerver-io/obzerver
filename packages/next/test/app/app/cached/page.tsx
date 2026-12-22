import { getCategories, getFeatured } from '../../lib/data';
export const dynamic = 'force-dynamic';
export default async function Cached() {
  const [categories, featured] = await Promise.all([getCategories(), getFeatured(1)]);
  return <p>{categories.length} categories, featured {featured.join(', ')}</p>;
}
