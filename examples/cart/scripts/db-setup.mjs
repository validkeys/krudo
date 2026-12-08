import pg from 'pg'

const url = new URL(process.env.KRUDO_DATABASE_URL ?? 'postgres://127.0.0.1:5432/krudo_example')
const database = url.pathname.slice(1)
url.pathname = '/postgres'

const client = new pg.Client({ connectionString: url.href })
await client.connect()
const { rows } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])
if (rows.length === 0) {
  await client.query(`CREATE DATABASE "${database}"`)
  console.log(`created database ${database}`)
} else {
  console.log(`database ${database} already exists`)
}
await client.end()
