// routes/imageRoutes.js
import express from 'express';
import { getUploadSignature, saveUploadedImage, getUserImages, getImageById, createCustomTransform } from '../controllers/imageController.js';
import authMiddleware from '../middleware/auth.js';

const router = express.Router();

// Apply auth middleware to all image routes for tenant isolation
router.use(authMiddleware);

// Direct-to-Cloudinary upload: get a signature, then save the resulting URL.
router.get('/sign-upload', getUploadSignature);
router.post('/save', saveUploadedImage);
router.get('/', getUserImages);
router.get('/:id', getImageById);
router.post('/:id/transform', createCustomTransform);

export default router;



