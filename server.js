const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

// CONNECT TO POSTGRES
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://neondb_owner:npg_Yup0fTZG1idt@ep-floral-voice-aptekc24.c-7.us-east-1.aws.neon.tech/neondb?sslmode=require',
  ssl: { rejectUnauthorized: false }
});

// 1. DATABASE MIGRATION SCRIPT (Runs on startup to create tables)
async function initDB() {
  const query = `
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price NUMERIC NOT NULL,
      stock INT NOT NULL,
      updated_at TIMESTAMP NOT NULL,
      deleted INT DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      updated_at TIMESTAMP NOT NULL,
      deleted INT DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      total_amount NUMERIC NOT NULL,
      items JSONB NOT NULL,
      updated_at TIMESTAMP NOT NULL,
      deleted INT DEFAULT 0
    );
  `;
  try {
    await pool.query(query);
    console.log("✅ Database tables initialized successfully.");
  } catch (err) {
    console.error("❌ Error initializing database:", err);
  }
}
initDB();

// 2. HEALTH ENDPOINT
app.get('/health', (req, res) => res.json({ status: 'healthy', time: new Date() }));

// 3. SYNC PULL ENDPOINT (Client asks: "Give me changes since last timestamp")
app.get('/sync/pull', async (req, res) => {
  const since = req.query.since || '1970-01-01 00:00:00';
  try {
    const products = await pool.query('SELECT * FROM products WHERE updated_at > $1', [since]);
    const customers = await pool.query('SELECT * FROM customers WHERE updated_at > $1', [since]);
    const sales = await pool.query('SELECT * FROM sales WHERE updated_at > $1', [since]);

    res.json({
      serverTime: new Date().toISOString(),
      changes: {
        products: products.rows,
        customers: customers.rows,
        sales: sales.rows
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. SYNC PUSH ENDPOINT (Client sends its Outbox changes to server)
// Implements Conflict Resolution: Last-Write-Wins based on client/server timestamps & Soft-deletes
app.post('/sync/push', async (req, res) => {
  const { outbox } = req.body;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    for (const item of outbox) {
      const { table, action, data } = item;
      const clientTime = new Date(data.updated_at);

      // Check if server already has a newer version (Conflict Resolution)
      const existing = await client.query(`SELECT updated_at FROM ${table} WHERE id = $1`, [data.id]);
      if (existing.rows.length > 0) {
        const serverTime = new Date(existing.rows[0].updated_at);
        if (serverTime > clientTime) {
          continue; // Server data is newer, skip this outbox item (Last-Write-Wins)
        }
      }

      // Process Writes/Updates/Soft-Deletes
      if (table === 'products') {
        await client.query(
          `INSERT INTO products (id, name, price, stock, updated_at, deleted) 
           VALUES ($1, $2, $3, $4, $5, $6) 
           ON CONFLICT (id) DO UPDATE SET name=$2, price=$3, stock=$4, updated_at=$5, deleted=$6`,
          [data.id, data.name, data.price, data.stock, data.updated_at, data.deleted || 0]
        );
      } else if (table === 'customers') {
        await client.query(
          `INSERT INTO customers (id, name, phone, updated_at, deleted) 
           VALUES ($1, $2, $3, $4, $5) 
           ON CONFLICT (id) DO UPDATE SET name=$2, phone=$3, updated_at=$4, deleted=$5`,
          [data.id, data.name, data.phone, data.updated_at, data.deleted || 0]
        );
      } else if (table === 'sales') {
        await client.query(
          `INSERT INTO sales (id, customer_id, total_amount, items, updated_at, deleted) 
           VALUES ($1, $2, $3, $4, $5, $6) 
           ON CONFLICT (id) DO UPDATE SET customer_id=$2, total_amount=$3, items=$4, updated_at=$5, deleted=$6`,
          [data.id, data.customer_id, data.total_amount, JSON.stringify(data.items), data.updated_at, data.deleted || 0]
        );
        
        // Deduct stock on server side for completed sale if it's a new write
        if (action === 'create' && (!data.deleted)) {
          for (const line of data.items) {
            await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [line.qty, line.product_id]);
          }
        }
      }
    }

    await client.query('COMMIT');
    res.json({ success: true, serverTime: new Date().toISOString() });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.listen(3000, () => console.log('🚀 Backend running on http://localhost:3000'));