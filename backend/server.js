// server.js
import 'dotenv/config'; // Modern clean environment initialization
import express from 'express';
import cors from 'cors';

import connectDB from './config/db.js';
import imageRoutes from './routes/imageRoutes.js';
import authRoutes from './routes/authRoutes.js'; 
const app = express();

app.use(cors());
app.use(express.json());

connectDB();

app.use('/api/auth', authRoutes);
app.use('/api/images', imageRoutes);

import './worker.js';

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`PixelForge Web Engine rendering natively via ES Modules on port: ${PORT}`));