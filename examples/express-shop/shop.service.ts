// The file name is the whole setup: classes exported from *.service.ts files are
// instrumented automatically, so every method below shows up in the Services view
// (CatalogService.list, CheckoutService.placeOrder, …) with no Obzerver code.
import { db, redis, BILLING_URL } from './db.ts';
import { NotFoundError, PaymentDeclinedError } from './errors.ts';

export interface CheckoutItem { productId: number; qty: number }
export interface CheckoutBody { items: CheckoutItem[]; coupon?: string }
export interface Product { id: number; name: string; price: string; stock: number }

export class CatalogService {
  async list(category: string): Promise<Product[]> {
    const key = `products:${category}`;
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached) as Product[];
    const { rows } = await db.query<Product>('SELECT id, name, price, stock FROM products WHERE category = $1 AND active = true ORDER BY id LIMIT 50', [category]);
    await redis.set(key, JSON.stringify(rows), 'EX', 20);
    return rows;
  }
  async findById(id: number): Promise<Product> {
    const { rows } = await db.query<Product>('SELECT * FROM products WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundError(`Product ${id} not found`);
    return rows[0];
  }
  async search(q: string): Promise<Pick<Product, 'id' | 'name'>[]> {
    // Deliberately unindexed search.
    const { rows } = await db.query("SELECT id, name FROM products WHERE name ILIKE '%' || $1 || '%' ORDER BY name LIMIT 20", [q]);
    return rows;
  }
}

export class OrdersService {
  async list(userId: string) {
    const { rows: orders } = await db.query<{ id: number; total: string; status: string; items?: unknown[] }>(
      'SELECT id, total, status, created_at FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [userId]);
    // N+1: one query per order (the kind of thing the Queries view flags).
    for (const o of orders) {
      const { rows } = await db.query('SELECT product_id, qty, price FROM order_items WHERE order_id = $1', [o.id]);
      o.items = rows;
    }
    return orders;
  }
  async findById(id: number, userId: string) {
    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!rows[0]) throw new NotFoundError('Order not found');
    return rows[0];
  }
}

export class PaymentsService {
  async charge(_userId: string, amount: number): Promise<{ id: string; amount: number }> {
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 180)); // payment provider latency
    if (Math.random() < 0.05) throw new PaymentDeclinedError('Card was declined (insufficient_funds)');
    return { id: `ch_${Date.now()}`, amount };
  }
}

export class CheckoutService {
  private readonly payments: PaymentsService;
  constructor(payments: PaymentsService) { this.payments = payments; }

  async applyCoupon(total: number, code?: string): Promise<number> {
    if (!code) return total;
    const { rows } = await db.query<{ code: string; discount: { percentOff: number } }>('SELECT code, discount FROM coupons WHERE code = $1', [code]);
    const coupon = rows[0];
    // Bug: unknown codes leave `coupon` undefined. The `!` hides it from the compiler, as real bugs do.
    return total * (1 - coupon!.discount.percentOff / 100);
  }

  async placeOrder(userId: string, { items, coupon }: CheckoutBody): Promise<{ orderId: number; total: number }> {
    const client = await db.connect();
    try {
      const ids = items.map((i) => i.productId);
      const { rows: products } = await client.query<Product>('SELECT id, price, stock FROM products WHERE id = ANY($1::int[])', [ids]);
      let total = items.reduce((n, i) => n + Number(products.find((p) => p.id === i.productId)?.price ?? 0) * i.qty, 0);
      total = await this.applyCoupon(total, coupon);
      await this.payments.charge(userId, total);
      await client.query('BEGIN');
      const { rows: [order] } = await client.query<{ id: number }>('INSERT INTO orders(user_id, total, status) VALUES($1, $2, $3) RETURNING id', [userId, total, 'paid']);
      for (const i of items) {
        await client.query('INSERT INTO order_items(order_id, product_id, qty, price) VALUES($1, $2, $3, $4)', [order.id, i.productId, i.qty, 10]);
        await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [i.qty, i.productId]);
      }
      await client.query('COMMIT');
      // Distributed call: traceparent is injected automatically.
      const res = await fetch(`${BILLING_URL}/invoices`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': userId }, body: JSON.stringify({ orderId: order.id, amount: total }) });
      if (!res.ok) console.warn(`billing returned ${res.status} for order ${order.id}`);
      return { orderId: order.id, total };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
}
