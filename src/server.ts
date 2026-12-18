import http from 'node:http';
import { env } from './config/env.js';
import { connectDatabase } from './config/db.js';
import { initAuth } from './modules/auth/auth.js';
import { createApp } from './app.js';

async function bootstrap() {
  const { db, client } = await connectDatabase();
  console.log(`Connected to MongoDB database: ${env.MONGODB_DB_NAME}`);

  initAuth(db, client);
  const app = createApp();
  const server = http.createServer(app);

  server.listen(env.PORT, () => {
    console.log(`Bechedaw.com API running on http://localhost:${env.PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start Bechedaw.com server:', err);
  process.exit(1);
});
