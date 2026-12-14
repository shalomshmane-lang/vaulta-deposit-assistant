// npm run seed  -> restores the database to data/seed.json
require('dotenv').config();
const db = require('./db');
const conn = db.open();
db.resetToSeed(conn);
console.log(`Seed restored into ${db.DB_PATH}`);
