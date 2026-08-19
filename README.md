# PixelForge Async

PixelForge Async is an asynchronous image-processing web application. Uploads go straight from the browser to Cloudinary (the server never touches file bytes), and heavier work — cropping, resizing, format/quality transforms — is decoupled from the request/response cycle via a Redis-backed job queue, so a slow or CPU-heavy transform never blocks the API.

The system uses **Express** as the API layer, **BullMQ + Redis** as the job queue, **Sharp (libvips)** for image transforms, **MongoDB** for metadata storage, and **Cloudinary** for all binary asset storage.

---

## 💎 Architecture & Design Decisions

### 1. Ingestion: zero-disk, signed direct upload
The server never receives file bytes at all. `GET /api/images/sign-upload` returns a short-lived, Cloudinary-signed payload (timestamp + folder, signed server-side with the API secret); the browser then POSTs the file straight to Cloudinary's API. The Express server acts purely as a signer, not a conduit — memory footprint per upload is effectively zero regardless of file size.

### 2. Queueing: shock absorption via BullMQ
`POST /:id/transform` validates the request, atomically marks the image `processing` in MongoDB, and pushes a small JSON job (image id, original URL, transform params — never image bytes) onto a BullMQ queue (`image_jobs`, backed by Redis), returning `202 Accepted` immediately. Traffic spikes become queue backlog instead of pileups of concurrent CPU-heavy work.

### 3. Delivery guarantees: automatic retries with backoff
Jobs are configured with `attempts: 3` and exponential backoff (3s → 6s → 12s). If a job throws (network blip, Cloudinary hiccup), BullMQ retries it automatically; the image is only marked `failed` once every attempt is exhausted, so transient errors don't surface as false failures to the user.

### 4. Data modeling: denormalized schema
Transformed variants are stored as an embedded array (`variants[]`) inside the parent `Image` document rather than a separate collection. Fetching an image and all of its processed variants resolves in a single read.

### 5. Process topology (current, and its tradeoff)
The API and the BullMQ worker currently run **in the same Node.js process** (`server.js` imports `worker.js` at boot) — a deliberate choice to keep the app deployable as a single free-tier service, at the cost of the worker and API sharing fault domains (a crash in native image-processing code can, in principle, take down the API too). Splitting them into independent processes is a known, deferred improvement.

---

## 🛠️ Technology Stack

### Backend
* **Runtime:** Node.js (ES Modules)
* **Framework:** Express 5
* **Database:** MongoDB & Mongoose
* **Job Queue:** BullMQ (Redis via `ioredis`)
* **Image Processing:** Sharp (libvips)
* **Media Storage:** Cloudinary (direct browser upload + server-side variant upload)
* **Auth:** JWT (`jsonwebtoken`) + `bcryptjs`

### Frontend
* **Build System:** Vite
* **Library:** React 19
* **Icons:** Lucide React
* **Styling:** Tailwind CSS 4

---

## 📂 Project Structure

```
├── backend/
│   ├── config/
│   │   ├── cloudinary.js      # Cloudinary SDK init (from CLOUDINARY_URL)
│   │   ├── db.js               # MongoDB/Mongoose connection
│   │   └── queue.js             # BullMQ Queue + Redis connection (producer + shared config)
│   ├── controllers/
│   │   ├── authController.js   # Register / login
│   │   └── imageController.js  # Upload signing, save, list, status, transform/enqueue
│   ├── middleware/
│   │   └── auth.js              # JWT verification, attaches req.user.id
│   ├── models/
│   │   ├── Image.js             # status enum + embedded variants[]
│   │   └── User.js
│   ├── routes/
│   │   ├── authRoutes.js
│   │   └── imageRoutes.js
│   ├── server.js                # API entrypoint — also boots the worker (see above)
│   ├── worker.js                # BullMQ consumer + Sharp processing pipeline
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── Auth.jsx         # Login / register
│   │   │   └── Dashboard.jsx    # Upload, cropper, transform controls, polling, download
│   │   ├── App.jsx
│   │   └── main.jsx
│   └── package.json
└── README.md
```

---

## 🚀 Getting Started

### Prerequisites
* **Node.js** v18+
* **MongoDB** (local or Atlas)
* **Redis** with a TCP endpoint (e.g. Upstash's Redis/TCP endpoint — *not* its REST API, which BullMQ can't use)
* **Cloudinary** account

### Environment Configuration

Backend — create `backend/.env`:
```env
PORT=5000
DATABASE_URL=mongodb+srv://...
REDIS_URL=rediss://...
CLOUDINARY_URL=cloudinary://...
JWT_SECRET=your_secret_signing_key
```

Frontend — create `frontend/.env` (see `frontend/.env.example`):
```env
VITE_API_URL=http://localhost:5000/api
```

### Installation
```bash
cd backend && npm install && cd ..
cd frontend && npm install && cd ..
```

### Running the Application

Backend (API + worker, single process):
```bash
cd backend
npm run dev      # nodemon server.js
# or: npm start  # node server.js
```

Frontend:
```bash
cd frontend
npm run dev
```
