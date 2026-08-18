// controllers/imageController.js
import cloudinary from '../config/cloudinary.js';
import Image from '../models/Image.js';
import { imageQueue } from '../config/queue.js';

// Step 1 of direct upload: hand the browser a signed set of params so it can
// upload straight to Cloudinary. The file never touches our server.
export const getUploadSignature = async (req, res) => {
    try {
        const timestamp = Math.round(Date.now() / 1000);
        const folder = 'pixelforge_originals';

        // Only these params are signed; the browser must send the same ones.
        const paramsToSign = { timestamp, folder };

        const signature = cloudinary.utils.api_sign_request(
            paramsToSign,
            cloudinary.config().api_secret
        );

        return res.status(200).json({
            signature,
            timestamp,
            folder,
            apiKey: cloudinary.config().api_key,
            cloudName: cloudinary.config().cloud_name,
        });
    } catch (err) {
        console.error('Signature generation failure:', err);
        return res.status(500).json({ error: 'Failed to generate upload signature.' });
    }
};

// Step 2 of direct upload: the browser has uploaded to Cloudinary and sends
// back the resulting URL/public_id. We just save the record.
export const saveUploadedImage = async (req, res) => {
    try {
        const { originalName, originalUrl, storageKey } = req.body;

        if (!originalUrl || !storageKey) {
            return res.status(400).json({ error: 'originalUrl and storageKey are required.' });
        }

        const newImage = await Image.create({
            userId: req.user.id,
            originalName: originalName || 'untitled',
            originalUrl,
            storageKey,
            status: 'completed',
            variants: [],
        });

        console.log(`Image registered (direct upload): ${newImage._id}`);

        return res.status(201).json({
            message: 'Image upload completed successfully.',
            image: newImage,
        });
    } catch (err) {
        console.error('Save uploaded image failure:', err);
        return res.status(500).json({ error: 'Failed to register uploaded image.' });
    }
};

// Handler to fetch all images for the logged-in user
export const getUserImages = async (req, res) => {
    try {
        const images = await Image.find({ userId: req.user.id }).sort({ createdAt: -1 });
        return res.status(200).json(images);
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
};

// Handler to fetch a single image and all its variants (Single disk read)
export const getImageById = async (req, res) => {
    try {
        const image = await Image.findOne({ _id: req.params.id, userId: req.user.id });
        if (!image) {
            return res.status(404).json({ error: 'Image not found.' });
        }
        return res.status(200).json(image);
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
};

// Handler to trigger a custom transformation (crop, resize, compression)
export const createCustomTransform = async (req, res) => {
    try {
        const { id } = req.params;
        const { resize, crop, compression } = req.body;

        // 1. Fetch image and verify ownership
        const image = await Image.findOne({ _id: id, userId: req.user.id });
        if (!image) {
            return res.status(404).json({ error: 'Image not found.' });
        }

        // 2. Validate inputs
        if (crop) {
            const { left, top, width, height } = crop;
            if (left === undefined || top === undefined || !width || !height || left < 0 || top < 0 || width <= 0 || height <= 0) {
                return res.status(400).json({ error: 'Invalid crop dimensions. left, top, width, and height must be positive integers.' });
            }
        }
        if (resize) {
            const { width, height } = resize;
            if ((width !== undefined && width <= 0) || (height !== undefined && height <= 0)) {
                return res.status(400).json({ error: 'Invalid resize dimensions. width and height must be positive integers.' });
            }
        }
        const quality = compression?.quality || 80;
        if (quality < 1 || quality > 100) {
            return res.status(400).json({ error: 'Quality must be an integer between 1 and 100.' });
        }

        // 3. Generate a descriptive name for this variant
        let name = 'custom';
        if (crop) name += `_crop_${crop.width}x${crop.height}`;
        if (resize) name += `_resize_${resize.width || 'auto'}x${resize.height || 'auto'}`;
        if (compression) name += `_${compression.format || 'webp'}_q${quality}`;

        // 4. Mark as processing FIRST (atomic write). This must land before the job
        //    is enqueued, otherwise a fast worker can finish and overwrite this status
        //    with 'completed' before we ever get to write 'processing' ourselves.
        await Image.updateOne({ _id: id }, { status: 'processing' });
        image.status = 'processing';

        // 5. Publish processing job to the BullMQ queue
        const jobPayload = {
            imageId: image._id,
            storageKey: image.storageKey,
            originalUrl: image.originalUrl,
            customTransform: {
                name,
                resize,
                crop,
                compression: {
                    format: compression?.format || 'webp',
                    quality
                }
            }
        };

        // Retries/backoff come from defaultJobOptions in config/queue.js.
        await imageQueue.add('transform', jobPayload);

        console.log(`Custom transformation job successfully enqueued for image: ${image._id} (Variant: ${name})`);

        return res.status(202).json({
            message: 'Custom transformation accepted and queued for processing.',
            variantName: name,
            image
        });

    } catch (err) {
        console.error('Custom transformation creation failure:', err);
        return res.status(500).json({ error: err.message });
    }
};

