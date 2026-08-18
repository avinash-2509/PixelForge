# PixelForge Async

PixelForge Async is an asynchronous image-processing web application. Uploads go straight from the browser to Cloudinary (the server never touches file bytes), and heavier work — cropping, resizing, format/quality transforms — is decoupled from the request/response cycle via a Redis-backed job queue, so a slow or CPU-heavy transform never blocks the API.

The system uses **Express** as the API layer, **BullMQ + Redis** as the job queue, **Sharp (libvips)** for image transforms, **MongoDB** for metadata storage, and **Cloudinary** for all binary asset storage.

---

## 🗺️ System Topology

```mermaid
graph TD
    Client[Client Browser]

    Client -->|1. GET sign-upload| API[Express API]
    API -->|2. signed params| Client
    Client -->|3. Direct upload| Cloudinary[(Cloudinary)]
    Client -->|4. POST save metadata| API
    API -->|create Image doc| MongoDB[(MongoDB)]

    Client -->|5. POST /:id/transform| API
    API -->|6. atomic status: processing| MongoDB
    API -->|7. enqueue job| Redis[(Redis: image_jobs)]

    subgraph Node Process [node server.js - API + Worker, same process]
        Worker[BullMQ Worker]
    end

    Redis -->|8. deliver job, concurrency 1| Worker
    Worker -->|9. fetch original| Cloudinary
    Worker -->|10. Sharp: crop/resize/format| Worker
    Worker -->|11. upload variant| Cloudinary
    Worker -->|12. push variant, status: completed/failed| MongoDB

    Client -.->|13. poll GET /:id every 2s| API
    Client -->|14. direct download| Cloudinary
```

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
The API and the BullMQ worker currently run **in the same Node.js process** (`server.js` imports `worker.js` at boot) — a deliberate choice to keep the app deployable as a single free-tier service, at the cost of the worker and API sharing fault domains (a crash in native image-processing code can, in principle, take down the API too). Splitting them into independent processes is a known, deferred improvement — see [Known Issues](#-known-issues--roadmap) below.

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

---

## ⚠️ Known Issues & Roadmap

Honest list of open items, roughly in priority order:

1. **Concurrent transform requests race on `Image.status`.** Two `POST /:id/transform` calls on the same image (double-click, duplicate request) enqueue two independent jobs with no coordination; whichever job's worker writes last wins the shared `status` field, which can leave a successfully-processed image marked `failed`. Fix: atomic compare-and-swap (`findOneAndUpdate` with `status: {$ne: 'processing'}`, reject with `409` if already in flight) instead of an unconditional status write.
2. **Non-idempotent retry uploads leak Cloudinary storage.** The worker's Cloudinary `public_id` includes a timestamp, so a BullMQ retry (which reruns the whole job from scratch) uploads a *new* file rather than overwriting the previous attempt's, orphaning it if the job fails after the upload but before the final DB write. Fix: deterministic `public_id` + `overwrite: true`, plus cleanup on final failure.
3. **Unbounded frontend polling.** `Dashboard.jsx` polls `GET /:id` every 2s with no max-attempt/timeout guard — a stuck job (e.g. worker crash mid-job) polls forever.
4. **API and worker share one process.** See design note above — splitting them (or at minimum using BullMQ's sandboxed/child-process processor mode) would isolate a native-code crash in Sharp from taking down the API.
5. **No automated tests.**
6. **No rate limiting** on auth endpoints or `sign-upload` (a valid JWT can currently request unlimited signed upload slots).
7. **JWTs are stored in `localStorage`**, not `HttpOnly` cookies — vulnerable to theft via XSS.
8. **No request schema validation library** (e.g. Zod/Joi) — validation is manual and inline in controllers.

Items 1 and 2 are actively tracked with drafted fixes, not yet applied.
