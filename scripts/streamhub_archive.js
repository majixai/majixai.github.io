const fs = require("fs");
const zlib = require("zlib");
const crypto = require("crypto");

const DB_PATH = "data/performer-images-db.json.gz";
const API_URL = process.env.API_URL ||
  "https://chaturbate.com/api/public/affiliates/onlinerooms/?wm=9cg6A&client_ip=request_ip&gender=f&limit=500";
const TARGET_TOTAL = Number(process.env.TARGET_TOTAL || 15000);
const PAGE_SIZE = Number(process.env.PAGE_SIZE || 500);
const MAX_FRAMES = Number(process.env.MAX_FRAMES_PER_PERFORMER || 1000);

function emptyDb() {
  return {
    updatedAt: "",
    maxFramesPerPerformer: MAX_FRAMES,
    totalImages: 0,
    performers: {},
    imageHistory: {},
    images: {}
  };
}

function readDb() {
  if (!fs.existsSync(DB_PATH)) return emptyDb();
  try {
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(DB_PATH)).toString("utf8"));
  } catch (error) {
    console.error("Could not read existing archive; starting a new archive:", error.message);
    return emptyDb();
  }
}

function hashBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function fetchImageHash(url) {
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return hashBuffer(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    return null;
  }
}

async function fetchPage(offset) {
  const separator = API_URL.includes("?") ? "&" : "?";
  const response = await fetch(`${API_URL}${separator}limit=${PAGE_SIZE}&offset=${offset}`, {
    headers: { "Accept": "application/json", "User-Agent": "MajixAI-StreamHub/1.0" }
  });
  if (!response.ok) throw new Error(`API HTTP ${response.status} at offset ${offset}`);
  const payload = await response.json();
  return Array.isArray(payload) ? payload : (payload.results || []);
}

async function main() {
  fs.mkdirSync("data", { recursive: true });
  const db = readDb();
  db.performers = db.performers || {};
  db.imageHistory = db.imageHistory || {};
  db.images = db.images || {};
  db.maxFramesPerPerformer = MAX_FRAMES;

  const collected = new Map();
  const pageCount = Math.ceil(TARGET_TOTAL / PAGE_SIZE);

  for (let page = 0; page < pageCount; page++) {
    const offset = page * PAGE_SIZE;
    try {
      const rows = await fetchPage(offset);
      for (const item of rows) collected.set(String(item.username || item.id || ""), item);
      if (!rows.length) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    } catch (error) {
      console.error(error.message);
    }
  }

  let appended = 0;
  let performerCount = 0;
  const capturedAt = Date.now();
  const observedAt = new Date(capturedAt).toISOString();

  for (const item of collected.values()) {
    const username = String(item.username || item.slug || "").trim();
    if (!username) continue;
    const id = String(item.id || username).trim();
    const imageUrl = item.image_url || item.imageUrl || "";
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
    performerCount++;

    if (!imageUrl) continue;
    const byteHash = await fetchImageHash(imageUrl);
    const history = Array.isArray(db.imageHistory[id]) ? db.imageHistory[id] : [];
    const legacyFrames = history.map((frame) => typeof frame === "string" ? frame : frame.imageUrl);
    const alreadyHasUrl = legacyFrames.includes(imageUrl);
    const alreadyHasHash = byteHash && history.some((frame) =>
      typeof frame === "object" && frame.byteHash && frame.byteHash === byteHash
    );

    if (!alreadyHasUrl && !alreadyHasHash) {
      history.push({ imageUrl, byteHash, capturedAt, observedAt });
      if (history.length > MAX_FRAMES) history.splice(0, history.length - MAX_FRAMES);
      db.imageHistory[id] = history;
      appended++;
    } else if (!history.length) {
      history.push({ imageUrl, byteHash, capturedAt, observedAt });
      db.imageHistory[id] = history;
      appended++;
    }

    const legacyKey = `${id}::${imageUrl.replace(/[?#].*$/, "")}`;
    if (!db.images[legacyKey]) {
      db.images[legacyKey] = { id, username, imageUrl, byteHash, capturedAt };
    }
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
