import pg from 'pg';
import { Redis } from 'ioredis';

export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgres://postgres@localhost:5433/postgres', max: 10 });
export const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6380', { maxRetriesPerRequest: 1 });
export const BILLING_URL = process.env.BILLING_URL || 'http://localhost:3002';
