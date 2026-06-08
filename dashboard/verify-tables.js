const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function verify() {
  const result = await pool.query(
    `SELECT table_name FROM information_schema.tables 
     WHERE table_schema = 'skynet' 
     AND table_name IN (
       'container_health', 'node_logs', 'peers', 'divergence_events',
       'consensus_metrics', 'consensus_health_scores', 'masternode_history',
       'masternode_metrics', 'masternode_scores'
     ) ORDER BY table_name`
  );
  
  console.log('\u2705 Tables found:', result.rows.length, '/ 9');
  result.rows.forEach(row => console.log('  -', row.table_name));
  
  if (result.rows.length === 9) {
    console.log('\n\ud83c\udf89 All Phase 2 tables created successfully!');
  } else {
    console.log('\n\u26a0\ufe0f Some tables are missing!');
  }
  
  await pool.end();
}

verify().catch(err => {
  console.error('\u274c Error:', err.message);
  process.exit(1);
});
