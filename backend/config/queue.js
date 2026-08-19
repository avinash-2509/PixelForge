// config/queue.js
// BullMQ queue setup (replaces the old RabbitMQ/CloudAMQP producer).
import 'dotenv/config';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';

// BullMQ needs a normal (TCP) Redis connection, not the Upstash REST client.
// In Upstash: enable the TCP/Redis endpoint and copy the "rediss://..." URL into REDIS_URL.
if (!process.env.REDIS_URL) {
  console.warn('[queue] REDIS_URL is not set. BullMQ will fail to connect until you add it to .env');
}

// A single shared connection for the producer side.
// maxRetriesPerRequest: null is required by BullMQ.
// family: 0 lets Node try both IPv4 and IPv6 addresses (Happy Eyeballs) instead of
// picking one — some hosts (e.g. Render) fail to reach Upstash's dual-stack DNS
// otherwise, which surfaces as an AggregateError with an empty .message.
export const connection = new IORedis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null,
  family: 0,
});

connection.on('connect', () => console.log('[queue] Redis connected (BullMQ).'));
connection.on('error', (err) => {
  const detail = err.errors ? err.errors.map((e) => e.message).join('; ') : err.message;
  console.error('[queue] Redis connection error:', detail || err);
});

// The name of our job queue. The worker listens on the same name.
export const IMAGE_QUEUE = 'image_jobs';

// The queue used by the API (producer) to add jobs.
// Default job options give us automatic retries with backoff, and auto-cleanup
// of finished jobs so Redis doesn't fill up.
export const imageQueue = new Queue(IMAGE_QUEUE, {
  connection,
  defaultJobOptions: {
    attempts: 3,                              // retry a failed job up to 3 times
    backoff: { type: 'exponential', delay: 3000 }, // wait 3s, then 6s, then 12s
    removeOnComplete: 1000,                   // keep the last 1000 completed jobs
    removeOnFail: 5000,                       // keep the last 5000 failed jobs for inspection
  },
});
