import mongoose from 'mongoose';
import { MongoClient, Db } from 'mongodb';
import { env } from './env.js';

let mongoClient: MongoClient | null = null;
let mongoDb: Db | null = null;

export async function connectDatabase(): Promise<{ db: Db; client: MongoClient }> {
  if (!env.MONGODB_URI) {
    throw new Error('MONGODB_URI is missing in environment variables.');
  }

  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(env.MONGODB_URI, {
      dbName: env.MONGODB_DB_NAME,
    });
  }

  if (!mongoClient) {
    mongoClient = new MongoClient(env.MONGODB_URI);
    await mongoClient.connect();
  }

  mongoDb = mongoClient.db(env.MONGODB_DB_NAME);
  return { db: mongoDb, client: mongoClient };
}

export function getMongoDb(): Db {
  if (!mongoDb) {
    throw new Error('MongoDB native client is not connected yet. Call connectDatabase() first.');
  }
  return mongoDb;
}

export function getMongoClient(): MongoClient {
  if (!mongoClient) {
    throw new Error('MongoDB client not initialized.');
  }
  return mongoClient;
}
