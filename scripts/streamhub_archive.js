const fs = require("fs");
const zlib = require("zlib");

const DB_PATH = "data/performer-images-db.json.gz";
const API_URL = process.env.API_URL ||
  "https://chaturbate.com/api/public/affiliates/onlinerooms/?wm=9cg6A&client_ip=request_ip&gender=f&limit=500";
const TARGET_TOTAL = Number(process.env.TARGET_TOTAL || 15000);
const PAGE_SIZE = Number(process.env.PAGE_SIZE || 500);
const FETCH_CONCURRENCY = Number(process.env.FETCH_CONCURRENCY || 5);

function emptyDb() {
  return {
    updatedAt: "",
    totalImages: 0,
    performers: {},
    imageHistory: {},
    performerSnapshots: {},
    images: {}
  };
}

function readDb() {
  if (!fs.existsSync(DB_PATH)) return emptyDb();
  try {
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(DB_PATH)).toString("utf8"));
  } catch (error) {
    throw new Error(`Could not read existing archive; refusing to replace it: ${error.message}`);
  }
}

async function fetchPage(offset) {
  const url = new URL(API_URL);
  url.searchParams.set("limit", String(PAGE_SIZE));
  url.searchParams.set("offset", String(offset));
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "Accept": "application/json", "User-Agent": "MajixAI-StreamHub/1.0" },
        signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw new Error(`API HTTP ${response.status} at offset ${offset}`);
      const payload = await response.json();
      return Array.isArray(payload) ? payload : (payload.results || []);
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
  throw lastError;
}

async function main() {
  fs.mkdirSync("data", { recursive: true });
  const db = readDb();
  db.performers = db.performers || {};
  db.imageHistory = db.imageHistory || {};
  db.performerSnapshots = db.performerSnapshots || {};
  db.images = db.images || {};

  const collected = new Map();
  for (const [key, frame] of Object.entries(db.images)) {
    if (!frame || !frame.id || !frame.imageUrl) continue;
    const id = String(frame.id).toLowerCase();
    const history = Array.isArray(db.imageHistory[id]) ? db.imageHistory[id] : [];
    if (!history.some((saved) =>
      (typeof saved === "string" ? saved : saved.imageUrl) === frame.imageUrl
    )) {
      history.push({
        imageUrl: frame.imageUrl,
        capturedAt: Number(frame.capturedAt) || 0,
        observedAt: frame.capturedAt ? new Date(Number(frame.capturedAt)).toISOString() : ""
      });
    }
    db.imageHistory[id] = history;
  }

  const pageCount = Math.ceil(TARGET_TOTAL / PAGE_SIZE);
  for (let firstPage = 0; firstPage < pageCount; firstPage += FETCH_CONCURRENCY) {
    const offsets = Array.from(
      { length: Math.min(FETCH_CONCURRENCY, pageCount - firstPage) },
      (_, index) => (firstPage + index) * PAGE_SIZE
    );
    const pages = await Promise.all(offsets.map((offset) => fetchPage(offset)));
    let hasRows = false;
    for (const rows of pages) {
      if (rows.length) hasRows = true;
      for (const item of rows) {
        const key = String(item.username || item.slug || item.id || "").trim().toLowerCase();
        if (key) collected.set(key, item);
      }
    }
    if (!hasRows || collected.size >= TARGET_TOTAL) break;
  }

  let appended = 0;
  let performerCount = 0;
  const capturedAt = Date.now();
  const observedAt = new Date(capturedAt).toISOString();

  for (const item of collected.values()) {
    const username = String(item.username || item.slug || "").trim();
    if (!username) continue;
    const id = username.toLowerCase();
    const sourceImageUrl = item.image_url || item.imageUrl || "";
    const imageUrl = sourceImageUrl ? (() => {
      const snapshotUrl = new URL(sourceImageUrl);
      snapshotUrl.searchParams.set("streamhub_capture", String(capturedAt));
      return snapshotUrl.toString();
    })() : "";
    const performer = {
      id,
      username,
      age: item.age ? Number(item.age) : null,
      status: item.current_show || item.status || "public",
      viewers: Number(item.num_users || item.viewers || 0),
      subject: item.room_subject || item.subject || "",
      tags: Array.isArray(item.tags) ? item.tags : [],
      imageUrl,
      birthday: item.birthday || null,
      birthDate: item.birth_date || null,
      birthdayPublic: Boolean(item.birthday_public),
      gender: item.gender || null,
      location: item.location || null,
      updatedAt: observedAt
    };
    db.performers[id] = performer;
    let snapshotKey = `${id}::${capturedAt}`;
    let snapshotCollision = 1;
    while (Object.prototype.hasOwnProperty.call(db.performerSnapshots, snapshotKey)) {
      snapshotKey = `${id}::${capturedAt}::${snapshotCollision++}`;
    }
    db.performerSnapshots[snapshotKey] = performer;
    performerCount++;

    if (!imageUrl) continue;
    const history = Array.isArray(db.imageHistory[id]) ? db.imageHistory[id] : [];
    history.push({ imageUrl, sourceImageUrl, capturedAt, observedAt });
    db.imageHistory[id] = history;
    let imageKey = `${id}::${capturedAt}`;
    let collision = 1;
    while (Object.prototype.hasOwnProperty.call(db.images, imageKey)) {
      imageKey = `${id}::${capturedAt}::${collision++}`;
    }
    db.images[imageKey] = { id, username, imageUrl, sourceImageUrl, capturedAt, observedAt };
    appended++;
  }

  db.updatedAt = observedAt;
  db.totalPerformers = Object.keys(db.performers).length;
  db.totalImages = Object.values(db.imageHistory).reduce(
    (total, frames) => total + (Array.isArray(frames) ? frames.length : 0),
    0
  );
  fs.writeFileSync(DB_PATH, zlib.gzipSync(JSON.stringify(db)));
  console.log(JSON.stringify({
    performersFetched: collected.size,
    performersStored: performerCount,
    newImages: appended,
    totalPerformers: db.totalPerformers,
    totalImages: db.totalImages,
    updatedAt: db.updatedAt
  }));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
