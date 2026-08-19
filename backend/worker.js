

// worker.js
// BullMQ worker: consumes 'transform' jobs, runs Sharp, uploads variants to Cloudinary.
import 'dotenv/config';
import mongoose from 'mongoose';
import { Worker } from 'bullmq';
import sharp from 'sharp';
import { Readable } from 'stream';
import cloudinary from './config/cloudinary.js';
import Image from './models/Image.js';
import { connection, IMAGE_QUEUE } from './config/queue.js';

// 1. Establish database connection for the worker.
//    (Runs in the same process as the API for now, but keeps its own guard.)
const connectDB = async () => {
  if (mongoose.connection.readyState === 1) return; // already connected by the API
  try {
    await mongoose.connect(process.env.DATABASE_URL);
    console.log('[Worker] Connected to MongoDB.');
  } catch (err) {
    console.error('[Worker] MongoDB connection failed:', err);
    process.exit(1);
  }
};

// Helper: convert a Buffer into a readable stream.
const bufferToStream = (buffer) => {
  const stream = new Readable();
  stream.push(buffer);
  stream.push(null); // Signals the end of the stream
  return stream;
};

// Helper: upload a transformed buffer back to Cloudinary via a stream.
const uploadStreamToCloudinary = (buffer, publicIdSuffix) => {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'pixelforge_variants',
        public_id: `${publicIdSuffix}_${Date.now()}`,
        resource_type: 'image',
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    bufferToStream(buffer).pipe(stream);
  });
};

// The actual job processor. Returning normally = success; throwing = failure (BullMQ retries).
const processJob = async (job) => {
  const { imageId, storageKey, originalUrl, customTransform } = job.data;
  console.log(`[Worker] Processing started for image: ${imageId}`);

  // No custom transform => nothing to do (default upload pointer). Succeed quietly.
  if (!customTransform) {
    console.log(`[Worker] No custom transform for image: ${imageId}. Skipping.`);
    return { skipped: true };
  }

  // Step A: mark as processing.
  await Image.findByIdAndUpdate(imageId, { status: 'processing' });

  // Step B: download the original image into a Buffer.
  const response = await fetch(originalUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch original image: ${response.statusText}`);
  }
  const originalBuffer = Buffer.from(await response.arrayBuffer());

  console.log(`[Worker] Running custom transform: ${customTransform.name} for image: ${imageId}`);

  // Build the Sharp chain dynamically.
  let sharpInstance = sharp(originalBuffer);

  // 1. Crop (first, so resize operates on the cropped box)
  if (customTransform.crop) {
    const { left, top, width, height } = customTransform.crop;
    sharpInstance = sharpInstance.extract({ left, top, width, height });
  }

  // 2. Resize
  if (customTransform.resize) {
    const { width, height, fit } = customTransform.resize;
    sharpInstance = sharpInstance.resize(width || null, height || null, { fit: fit || 'cover' });
  }

  // 3. Compression & format
  const format = customTransform.compression?.format || 'webp';
  const quality = customTransform.compression?.quality || 80;
  sharpInstance = sharpInstance.toFormat(format, { quality });

  const transformedBuffer = await sharpInstance.toBuffer();

  // Upload the transformed variant to Cloudinary.
  const uploadResult = await uploadStreamToCloudinary(
    transformedBuffer,
    `${storageKey}_${customTransform.name}`
  );

  const variant = {
    transformationType: customTransform.name,
    url: uploadResult.secure_url,
    storageKey: uploadResult.public_id,
  };

  // Save the variant and mark completed.
  await Image.findByIdAndUpdate(imageId, {
    status: 'completed',
    $push: { variants: variant },
  });

  console.log(`[Worker] Completed processing for image: ${imageId}`);
  return variant;
};

const startWorker = async () => {
  await connectDB();

  const worker = new Worker(IMAGE_QUEUE, processJob, {
    connection,
    concurrency: 1, // process one job at a time (matches the old prefetch(1))
  });

  console.log(`[Worker] Listening on queue: ${IMAGE_QUEUE}`);

  // Completion signal — this is what BullMQ gives you for free.
  worker.on('completed', (job) => {
    console.log(`[Worker] Job ${job.id} completed for image: ${job.data.imageId}`);
  });

  // Fired only after all retry attempts are exhausted.
  worker.on('failed', async (job, err) => {
    console.error(`[Worker] Job ${job?.id} failed for image: ${job?.data?.imageId}:`, err.stack || err.message);
    if (job && job.attemptsMade >= (job.opts.attempts || 1) && job.data?.imageId) {
      try {
        await Image.findByIdAndUpdate(job.data.imageId, { status: 'failed' });
      } catch (dbErr) {
        console.error('[Worker] Failed to write error status to DB:', dbErr.message);
      }
    }
  });

  worker.on('error', (err) => {
    const detail = err.errors ? err.errors.map((e) => e.message).join('; ') : err.message;
    console.error('[Worker] Worker error:', detail || err);
  });
};

startWorker();
