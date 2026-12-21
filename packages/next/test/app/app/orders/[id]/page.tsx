export const dynamic = 'force-dynamic';
export default async function Order({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (id === 'boom') throw new Error('order exploded');
  return <p>order {id}</p>;
}
