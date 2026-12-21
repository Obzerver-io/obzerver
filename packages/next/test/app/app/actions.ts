'use server';
export async function createOrder(form: FormData) { if (form.get('fail')) throw new Error('payment declined'); return { ok: true }; }
export async function deleteOrder(id: string) { return { deleted: id }; }
