/**
 * VẬT LÝ 12 MASTER — SERVERLESS PROCTOR & GRADER (CẤP ĐỘ 2 • ULTRA-CACHE 24H)
 * Chạy trên Cloudflare Workers:
 *  - Cloudflare Edge Cache + Isolate RAM Cache 24h (giảm >95% băng thông Firebase)
 *  - Gộp luồng chống tải trùng (Request Coalescing) & kiểm tra phiên bản 20 byte
 *  - Tách ảnh Base64 thành endpoint ảnh nhị phân /api/q-image/:id (cache trình duyệt 7 ngày)
 *  - Chống lộ đáp án, chống sửa đồng hồ & giả mạo điểm 100%
 */

const TF_SCORE_TABLE = { 0: 0, 1: 0.1, 2: 0.25, 3: 0.5, 4: 1.0 };
const MISSING_IMG_TAG = "[CẦN BỔ SUNG HÌNH/BẢNG]";
const DIFF_WEIGHTS = {
  easy:     { "Biết": 0.65, "Hiểu": 0.30, "Vận dụng": 0.05, "Vận dụng cao": 0.00 },
  medium:   { "Biết": 0.40, "Hiểu": 0.30, "Vận dụng": 0.25, "Vận dụng cao": 0.05 },
  hard:     { "Biết": 0.10, "Hiểu": 0.25, "Vận dụng": 0.40, "Vận dụng cao": 0.25 },
  olympiad: { "Biết": 0.00, "Hiểu": 0.15, "Vận dụng": 0.35, "Vận dụng cao": 0.50 }
};

// Ngưỡng bộ nhớ đệm (Cache TTL)
const BANK_TTL_SEC = 86400;                  // 24 giờ cho Kho câu hỏi
const BANK_TTL_MS = BANK_TTL_SEC * 1000;
const VERSION_CHECK_MS = 5 * 60 * 1000;      // 5 phút kiểm tra 20-byte version 1 lần
const ASSIGNMENTS_TTL_MS = 60 * 1000;        // 60 giây cho danh sách Đề giao
const SETTINGS_TTL_MS = 30 * 1000;           // 30 giây cho công tắc khóa Luyện tập

// Khóa nội bộ lưu trên Cloudflare Edge Cache (không thể truy cập từ bên ngoài)
const EDGE_BANK_CACHE_URL = "https://vl12-internal-cache.local/v2/bank-bundle.json";
const EDGE_PUBLIC_CACHE_URL = "https://vl12-internal-cache.local/v2/bank-public.json";

// Bộ nhớ đệm trong Worker Isolate
let botAuthCache = { idToken: "", expiresAt: 0 };
let bankCache = {
  items: null,          // Mảng câu hỏi (đã thay Base64 thành /api/q-image/:id)
  images: {},           // Map: questionId -> chuỗi data:image/... gốc
  version: "",          // Giá trị __meta_bank_version
  loadedAt: 0,
  lastVerCheckAt: 0,
  source: "none"        // "firebase" | "edge-cache"
};
let inFlightBankPromise = null;
let assignmentsCache = { map: null, loadedAt: 0 };
let settingsCache = { data: null, loadedAt: 0 };

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, ctx, url);
      } catch (err) {
        return jsonRes({ ok: false, error: err?.message || "Lỗi máy chủ nội bộ" }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};

function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

/* =========================================================================
   1. XÁC THỰC BOT CHẤM BÀI VỚI FIREBASE AUTHENTICATION
========================================================================= */
async function getBotToken(env) {
  if (botAuthCache.idToken && Date.now() < botAuthCache.expiresAt - 120000) {
    return botAuthCache.idToken;
  }
  if (!env.FB_WEB_API_KEY || !env.GRADER_EMAIL || !env.GRADER_PASSWORD) {
    throw new Error("Thiếu biến môi trường bí mật (FB_WEB_API_KEY / GRADER_EMAIL / GRADER_PASSWORD) trên Cloudflare.");
  }
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(env.FB_WEB_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: env.GRADER_EMAIL,
        password: env.GRADER_PASSWORD,
        returnSecureToken: true
      })
    }
  );
  const data = await res.json();
  if (!res.ok || !data.idToken) {
    throw new Error("Bot chấm bài đăng nhập Firebase thất bại: " + (data?.error?.message || res.status));
  }
  botAuthCache = {
    idToken: data.idToken,
    expiresAt: Date.now() + Number(data.expiresIn || 3600) * 1000
  };
  return botAuthCache.idToken;
}

async function fbFetch(env, path, method = "GET", body = null) {
  const dbUrl = String(env.FB_DB_URL || "").trim().replace(/\/+$/, "");
  if (!dbUrl) throw new Error("Thiếu biến FB_DB_URL trên Cloudflare.");
  const token = await getBotToken(env);
  const sep = path.includes("?") ? "&" : "?";
  const url = `${dbUrl}/${path.replace(/^\/+/, "")}${sep}auth=${encodeURIComponent(token)}`;
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Firebase ${method} ${path} lỗi HTTP ${res.status}: ${txt.slice(0, 120)}`);
  }
  return res.json();
}

/* =========================================================================
   2. ĐỘNG CƠ CACHE 24H ĐA TẦNG (RAM + CLOUDFLARE EDGE CACHE + VERSION 20B)
========================================================================= */
function getEdgeCache() {
  return (typeof caches !== "undefined" && caches.default) ? caches.default : null;
}

async function readBankFromEdgeCache() {
  const cache = getEdgeCache();
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(EDGE_BANK_CACHE_URL));
    if (!hit) return null;
    const bundle = await hit.json();
    if (bundle && Array.isArray(bundle.items) && bundle.items.length > 0) {
      return bundle;
    }
  } catch {}
  return null;
}

function writeBankToEdgeCache(bundle, ctx) {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    const resp = new Response(JSON.stringify(bundle), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${BANK_TTL_SEC}`
      }
    });
    const p = cache.put(new Request(EDGE_BANK_CACHE_URL), resp).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  } catch {}
}

async function purgeAllEdgeCaches() {
  const cache = getEdgeCache();
  if (!cache) return;
  try {
    await Promise.all([
      cache.delete(new Request(EDGE_BANK_CACHE_URL)).catch(() => {}),
      cache.delete(new Request(EDGE_PUBLIC_CACHE_URL)).catch(() => {})
    ]);
  } catch {}
}

async function checkRemoteBankVersion(env) {
  try {
    const v = await fbFetch(env, "question_bank/__meta_bank_version.json");
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

async function getBankBundle(env, ctx, forceRefresh = false) {
  const now = Date.now();

  // Tầng 1: Kiểm tra RAM Cache trong Worker Isolate (tốn 0 byte Firebase)
  if (!forceRefresh && bankCache.items && (now - bankCache.loadedAt < BANK_TTL_MS)) {
    // Mỗi 5 phút kiểm tra 20-byte version để tự động cập nhật nếu GV vừa sửa CMS
    if (now - bankCache.lastVerCheckAt >= VERSION_CHECK_MS) {
      bankCache.lastVerCheckAt = now;
      const remoteVer = await checkRemoteBankVersion(env);
      if (!remoteVer || remoteVer === bankCache.version) {
        return { ...bankCache, hit: "ram" };
      }
      // Phiên bản kho đã đổi -> rơi xuống dưới để tải bản mới
    } else {
      return { ...bankCache, hit: "ram" };
    }
  }

  // Tầng 2: Nếu RAM vừa khởi động nguội (cold start), đọc từ Cloudflare Edge Cache 24h (tốn 0 byte Firebase)
  if (!forceRefresh) {
    const edgeBundle = await readBankFromEdgeCache();
    if (edgeBundle && (now - Number(edgeBundle.loadedAt || 0) < BANK_TTL_MS)) {
      bankCache = {
        items: edgeBundle.items,
        images: edgeBundle.images || {},
        version: edgeBundle.version || "",
        loadedAt: Number(edgeBundle.loadedAt || now),
        lastVerCheckAt: now,
        source: "edge-cache"
      };
      return { ...bankCache, hit: "edge" };
    }
  }

  // Tầng 3: Tải từ Firebase (gộp luồng để 50 HS bấm cùng lúc chỉ tạo 1 request duy nhất)
  if (inFlightBankPromise) {
    return inFlightBankPromise;
  }

  inFlightBankPromise = (async () => {
    const raw = await fbFetch(env, "question_bank.json");
    const remoteVer = (raw && typeof raw.__meta_bank_version === "string") ? raw.__meta_bank_version : "";
    const rawList = raw && typeof raw === "object"
      ? (Array.isArray(raw) ? raw : Object.values(raw)).filter(q => q && typeof q === "object" && q.stem && q.type)
      : [];

    // Tách toàn bộ ảnh Base64 sang map riêng, thay bằng URL nhẹ /api/q-image/:id
    const images = {};
    const items = rawList.map(q => {
      if (q.image && typeof q.image === "string" && q.image.startsWith("data:image/")) {
        images[q.id] = q.image;
        return { ...q, image: `/api/q-image/${encodeURIComponent(q.id)}` };
      }
      return q;
    });

    const loadedAt = Date.now();
    const bundle = { items, images, version: remoteVer, loadedAt };
    bankCache = { ...bundle, lastVerCheckAt: loadedAt, source: "firebase" };
    writeBankToEdgeCache(bundle, ctx);
    return { ...bankCache, hit: "firebase" };
  })();

  try {
    return await inFlightBankPromise;
  } finally {
    inFlightBankPromise = null;
  }
}

async function getAssignmentsMap(env, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && assignmentsCache.map && (now - assignmentsCache.loadedAt < ASSIGNMENTS_TTL_MS)) {
    return assignmentsCache.map;
  }
  const raw = await fbFetch(env, "assignments.json").catch(() => null);
  const map = (raw && typeof raw === "object") ? raw : {};
  assignmentsCache = { map, loadedAt: now };
  return map;
}

async function getAppSettings(env, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && settingsCache.data && (now - settingsCache.loadedAt < SETTINGS_TTL_MS)) {
    return settingsCache.data;
  }
  const raw = await fbFetch(env, "app_settings.json").catch(() => null);
  const data = (raw && typeof raw === "object") ? raw : {};
  settingsCache = { data, loadedAt: now };
  return data;
}

async function getLockedQuestionIds(env) {
  const locked = new Set();
  const map = await getAssignmentsMap(env);
  const now = Date.now();
  Object.values(map).forEach(asg => {
    if (!asg || !asg.hideAnswersUntilClose || asg.manualUnlockReview) return;
    const openMs = asg.openAt ? Date.parse(asg.openAt) : null;
    const closeMs = asg.closeAt ? Date.parse(asg.closeAt) : null;
    if (openMs && !Number.isNaN(openMs) && now < openMs) return;
    if (closeMs && !Number.isNaN(closeMs) && now > closeMs) return;
    (asg.questionIds || []).forEach(id => locked.add(id));
  });
  return locked;
}

/* =========================================================================
   3. TIỆN ÍCH CẮT SẠCH ĐÁP ÁN, LỌC CÂU & TRỘN ĐỀ PHÍA MÁY CHỦ
========================================================================= */
function isMissingImage(q) {
  return Boolean(q && typeof q.stem === "string" && q.stem.includes(MISSING_IMG_TAG) && !(q.image && q.image.trim()));
}

function normalizeLevel(rawLevel) {
  const s = String(rawLevel || "").trim().toLowerCase();
  if (s === "biết" || s === "nhận biết" || s === "nb") return "Biết";
  if (s === "vận dụng cao" || s === "vdc" || s === "nâng cao") return "Vận dụng cao";
  if (s === "vận dụng" || s === "vận dụng thấp" || s === "vd" || s === "vdt") return "Vận dụng";
  return "Hiểu";
}

function stripAnswersForClient(q) {
  const clean = {
    id: q.id,
    chapter: q.chapter,
    topic: q.topic || "",
    level: q.level || "Hiểu",
    type: q.type,
    isRealWorld: Boolean(q.isRealWorld),
    stem: q.stem,
    image: q.image || "",
    unit: q.unit || ""
  };
  if (q.type === "mcq" && Array.isArray(q.options)) {
    clean.options = [...q.options];
  } else if (q.type === "tf" && Array.isArray(q.statements)) {
    clean.statements = q.statements.map(st => ({ key: st.key, text: st.text }));
  }
  return clean;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pickByDifficulty(pool, count, diffId = "medium", doShuffle = true) {
  const clean = (pool || []).filter(q => !isMissingImage(q));
  const targetN = Math.min(Math.max(0, Number(count || 0)), clean.length);
  if (targetN === 0) return [];
  const weights = DIFF_WEIGHTS[diffId] || DIFF_WEIGHTS.medium;
  const levels = ["Biết", "Hiểu", "Vận dụng", "Vận dụng cao"];
  const queues = {};
  levels.forEach(lv => {
    const sub = clean.filter(q => normalizeLevel(q.level) === lv);
    queues[lv] = doShuffle ? shuffle(sub) : [...sub];
  });

  const picked = [];
  let remaining = targetN;
  levels.forEach(lv => {
    const want = Math.min(remaining, Math.round(targetN * (weights[lv] || 0)));
    for (let i = 0; i < want && queues[lv].length > 0; i++) {
      picked.push(queues[lv].shift());
      remaining--;
    }
  });
  if (remaining > 0) {
    const leftovers = shuffle(levels.flatMap(lv => queues[lv]));
    picked.push(...leftovers.slice(0, remaining));
  }
  return doShuffle ? shuffle(picked) : picked;
}

function normalizeStudentKey(className, name) {
  const clean = s => String(s || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/[ĐÐƉ]/g, "D").replace(/[đðɖ]/g, "d")
    .trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `${clean(className)}__${clean(name)}`;
}

function parseVnNum(raw) {
  if (raw === null || raw === undefined) return NaN;
  const s = String(raw).trim().replace(/,/g, ".").replace(/\s+/g, "");
  const m = s.match(/^[-+]?\d*\.?\d+/);
  return m ? parseFloat(m[0]) : NaN;
}

function getExpectedSec(q) {
  if (Number(q?.expectedSec) > 0) return Number(q.expectedSec);
  const lv = normalizeLevel(q?.level);
  if (q?.type === "tf") return lv === "Biết" ? 180 : lv === "Vận dụng cao" ? 270 : lv === "Vận dụng" ? 240 : 210;
  if (q?.type === "short") return lv === "Biết" ? 90 : lv === "Vận dụng cao" ? 180 : lv === "Vận dụng" ? 150 : 120;
  return lv === "Biết" ? 45 : lv === "Vận dụng cao" ? 150 : lv === "Vận dụng" ? 120 : 75;
}

async function signIntegrity(secret, payloadStr) {
  const data = new TextEncoder().encode(`${secret || "VL12_SRV"}|${payloadStr}`);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return "srv256:" + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

/* =========================================================================
   4. BỘ ĐỊNH TUYẾN API
========================================================================= */
async function handleApi(request, env, ctx, url) {
  const path = url.pathname;

  // 4.1 Kiểm tra sức khỏe & trạng thái Cache 24h (mặc định KHÔNG tải lại Firebase; thêm ?refresh=1 để ép tải)
  if (path === "/api/health" && request.method === "GET") {
    const force = url.searchParams.get("refresh") === "1";
    const bundle = await getBankBundle(env, ctx, force);
    return jsonRes({
      ok: true,
      mode: "Cloudflare Workers Serverless Level 2 (Cache 24h)",
      bankCount: bundle.items.length,
      offloadedImageCount: Object.keys(bundle.images || {}).length,
      cacheSource: bundle.hit || bundle.source,
      cacheAgeSec: Math.max(0, Math.round((Date.now() - (bundle.loadedAt || Date.now())) / 1000)),
      cacheTtlSec: BANK_TTL_SEC,
      bankVersion: bundle.version || "(chưa gắn version)",
      serverTime: new Date().toISOString()
    });
  }

  // 4.2 Làm mới Cache thủ công ngay sau khi GV vừa thêm/sửa câu hỏi trong Kho CMS
  if (path === "/api/refresh-cache" && (request.method === "GET" || request.method === "POST")) {
    assignmentsCache = { map: null, loadedAt: 0 };
    settingsCache = { data: null, loadedAt: 0 };
    await purgeAllEdgeCaches();
    const bundle = await getBankBundle(env, ctx, true);
    return jsonRes({
      ok: true,
      message: "Đã làm mới toàn bộ bộ nhớ đệm 24h thành công!",
      bankCount: bundle.items.length,
      offloadedImageCount: Object.keys(bundle.images || {}).length,
      bankVersion: bundle.version || "",
      refreshedAt: new Date().toISOString()
    });
  }

  // 4.3 Phục vụ từng ảnh câu hỏi dạng nhị phân (Cache trình duyệt & Edge 7 ngày, không gửi Base64 cồng kềnh)
  if (path.startsWith("/api/q-image/") && request.method === "GET") {
    let qId = "";
    try {
      qId = decodeURIComponent(path.slice("/api/q-image/".length));
    } catch {
      return new Response("Bad image ID", { status: 400 });
    }
    const edgeCache = getEdgeCache();
    const cacheKey = new Request(url.toString());
    if (edgeCache) {
      const cachedImg = await edgeCache.match(cacheKey).catch(() => null);
      if (cachedImg) return cachedImg;
    }

    const bundle = await getBankBundle(env, ctx, false);
    const dataUrl = bundle.images ? bundle.images[qId] : "";
    if (!dataUrl || typeof dataUrl !== "string") {
      return new Response("Image not found", { status: 404 });
    }
    const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!m) {
      return new Response("Invalid image data", { status: 422 });
    }
    const mime = m[1];
    const binStr = atob(m[2]);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);

    const imgResp = new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "public, max-age=604800, immutable"
      }
    });
    if (edgeCache) {
      const p = edgeCache.put(cacheKey, imgResp.clone()).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
    }
    return imgResp;
  }

  // 4.4 Kho câu hỏi công khai ĐÃ CẮT SẠCH ĐÁP ÁN & TÁCH ẢNH NHẸ (Cache trình duyệt 15 phút)
  if (path === "/api/bank-public" && request.method === "GET") {
    const [bundle, lockedIds] = await Promise.all([
      getBankBundle(env, ctx, false),
      getLockedQuestionIds(env)
    ]);
    const cleanList = bundle.items
      .filter(q => !lockedIds.has(q.id))
      .map(stripAnswersForClient);
    return jsonRes(
      {
        ok: true,
        cacheSource: bundle.hit || bundle.source,
        hiddenLockedCount: bundle.items.length - cleanList.length,
        questions: cleanList
      },
      200,
      { "Cache-Control": "public, max-age=900, stale-while-revalidate=86400" }
    );
  }

  // 4.5 Kiểm tra 1 câu ở chế độ Luyện tập tự do (tự chặn nếu đang khóa Luyện tập hoặc câu niêm phong)
  if (path === "/api/check-practice" && request.method === "POST") {
    const body = await request.json();
    const { questionId, answer } = body || {};
    const [settings, lockedIds, bundle] = await Promise.all([
      getAppSettings(env),
      getLockedQuestionIds(env),
      getBankBundle(env, ctx, false)
    ]);
    if (settings && settings.lockPracticeTab) {
      return jsonRes({ ok: false, error: "Giáo viên đang khóa mục Luyện tập tự do trong giờ kiểm tra." }, 403);
    }
    if (lockedIds.has(questionId)) {
      return jsonRes({ ok: false, error: "Câu hỏi này đang nằm trong đề kiểm tra niêm phong đáp án." }, 403);
    }
    const q = bundle.items.find(x => x.id === questionId);
    if (!q) return jsonRes({ ok: false, error: "Không tìm thấy câu hỏi." }, 404);
    const graded = gradeQuestionServer(q, answer, null);
    return jsonRes({
      ok: true,
      result: {
        isCorrect: graded.isCorrect,
        earned: graded.earned,
        max: graded.max,
        correctText: graded.correctText,
        explanation: q.explanation || ""
      }
    });
  }

  // 4.6 Bắt đầu phiên thi: trộn đề phía máy chủ, lưu bản đồ trộn bí mật vào /exam_sessions
  if (path === "/api/start-exam" && request.method === "POST") {
    const body = await request.json();
    const { studentName, className, assignmentId, matrix } = body || {};
    if (!studentName || !className) {
      return jsonRes({ ok: false, error: "Thiếu họ tên hoặc lớp học sinh." }, 400);
    }
    const studentKey = normalizeStudentKey(className, studentName);
    const bundle = await getBankBundle(env, ctx, false);
    const bank = bundle.items;

    let selectedRaw = [];
    let scopeLabel = "Tổng hợp";
    let durationMin = 20;
    let examCode = "VL12-" + Math.floor(1000 + Math.random() * 9000);
    let hideAnswersUntilClose = false;
    let closeAt = "";
    let assignmentTitle = "";
    let assignmentMode = "";
    let difficulty = "medium";
    let shuffleOpts = true;
    let proctor = { strictMode: false, autoSubmit: false, maxLeaves: 99, maxAwaySec: 9999 };

    if (assignmentId) {
      const asgMap = await getAssignmentsMap(env);
      const asg = asgMap[assignmentId] || await fbFetch(env, `assignments/${encodeURIComponent(assignmentId)}.json`);
      if (!asg) return jsonRes({ ok: false, error: "Không tìm thấy Đề GV giao." }, 404);

      const personalKeys = Array.isArray(asg.targetStudentKeys) ? asg.targetStudentKeys.filter(Boolean) : [];
      if ((personalKeys.length > 0 || asg.isPersonalRemediation) && !personalKeys.includes(studentKey)) {
        return jsonRes({ ok: false, error: "Đây là phiếu bổ trợ cá nhân hóa dành riêng cho học sinh khác." }, 403);
      }

      const now = Date.now();
      if (asg.openAt && now < Date.parse(asg.openAt)) {
        return jsonRes({ ok: false, error: "Đề kiểm tra chưa đến giờ mở theo đồng hồ máy chủ." }, 403);
      }
      if (asg.closeAt && now > Date.parse(asg.closeAt)) {
        return jsonRes({ ok: false, error: "Đã hết hạn nộp bài theo đồng hồ máy chủ." }, 403);
      }

      if (Number(asg.maxAttempts || 0) > 0) {
        const stuSubs = await fbFetch(
          env,
          `submissions.json?orderBy=${encodeURIComponent('"studentKey"')}&equalTo=${encodeURIComponent(`"${studentKey}"`)}`
        ).catch(() => ({}));
        const doneCnt = Object.values(stuSubs || {}).filter(s => s && s.assignmentId === assignmentId).length;
        if (doneCnt >= Number(asg.maxAttempts)) {
          return jsonRes({ ok: false, error: `Bạn đã dùng hết ${doneCnt}/${asg.maxAttempts} lượt làm bài.` }, 403);
        }
      }

      scopeLabel = asg.title;
      assignmentTitle = asg.title;
      assignmentMode = asg.mode || "fixed_shuffled";
      durationMin = Math.max(1, Number(asg.durationMin || 15));
      examCode = `${assignmentId.slice(-4)}-${Math.floor(100 + Math.random() * 900)}`;
      hideAnswersUntilClose = Boolean(asg.hideAnswersUntilClose && !asg.manualUnlockReview);
      closeAt = asg.closeAt || "";
      shuffleOpts = Boolean(asg.shuffleOptions);
      difficulty = asg.matrixConfig?.difficulty || "medium";
      if (asg.proctor) proctor = asg.proctor;

      if (asg.mode === "matrix_isomorphic" && asg.matrixConfig) {
        const mc = asg.matrixConfig;
        const chSet = new Set(Array.isArray(mc.selectedChapters) && mc.selectedChapters.length ? mc.selectedChapters : ["CH1", "CH2", "CH3", "CH4"]);
        const pool = bank.filter(q => chSet.has(q.chapter) && !isMissingImage(q));
        const p1 = pickByDifficulty(pool.filter(q => q.type === "mcq"), mc.mcqCount || 0, difficulty, asg.shuffleQuestions);
        const p2 = pickByDifficulty(pool.filter(q => q.type === "tf"), mc.tfCount || 0, difficulty, asg.shuffleQuestions);
        const p3 = pickByDifficulty(pool.filter(q => q.type === "short"), mc.shortCount || 0, difficulty, asg.shuffleQuestions);
        selectedRaw = [...p1, ...p2, ...p3];
      } else {
        const rawList = (asg.questionIds || []).map(id => bank.find(q => q.id === id)).filter(Boolean);
        const p1 = rawList.filter(q => q.type === "mcq");
        const p2 = rawList.filter(q => q.type === "tf");
        const p3 = rawList.filter(q => q.type === "short");
        selectedRaw = [
          ...(asg.shuffleQuestions ? shuffle(p1) : p1),
          ...(asg.shuffleQuestions ? shuffle(p2) : p2),
          ...(asg.shuffleQuestions ? shuffle(p3) : p3)
        ];
      }
    } else {
      const lockedIds = await getLockedQuestionIds(env);
      const chs = Array.isArray(matrix?.selectedChapters) && matrix.selectedChapters.length
        ? matrix.selectedChapters : ["CH1", "CH2", "CH3", "CH4"];
      const chSet = new Set(chs);
      const pool = bank.filter(q => chSet.has(q.chapter) && !lockedIds.has(q.id) && !isMissingImage(q));
      difficulty = matrix?.difficulty || "medium";
      const doShuf = matrix?.shuffleAll !== false;
      const p1 = pickByDifficulty(pool.filter(q => q.type === "mcq"), matrix?.mcqCount || 0, difficulty, doShuf);
      const p2 = pickByDifficulty(pool.filter(q => q.type === "tf"), matrix?.tfCount || 0, difficulty, doShuf);
      const p3 = pickByDifficulty(pool.filter(q => q.type === "short"), matrix?.shortCount || 0, difficulty, doShuf);
      selectedRaw = [...p1, ...p2, ...p3];
      durationMin = Math.max(5, Math.min(90, Number(matrix?.durationMin || 20)));
      shuffleOpts = doShuf;
      scopeLabel = matrix?.scopeLabel || `Luyện đề (${chs.join(", ")})`;
    }

    if (selectedRaw.length === 0) {
      return jsonRes({ ok: false, error: "Không đủ câu hỏi khả dụng để tạo đề." }, 400);
    }

    const clientQuestions = [];
    const sessionItems = [];
    const letters = ["a", "b", "c", "d"];

    selectedRaw.forEach(q => {
      const cq = stripAnswersForClient(q);
      const meta = { id: q.id, optionMap: null, tfKeyMap: null };

      if (q.type === "mcq" && Array.isArray(cq.options) && cq.options.length === 4) {
        const idxs = shuffleOpts ? shuffle([0, 1, 2, 3]) : [0, 1, 2, 3];
        cq.options = idxs.map(origI => q.options[origI]);
        meta.optionMap = idxs;
      } else if (q.type === "tf" && Array.isArray(cq.statements) && cq.statements.length === 4) {
        const origKeys = q.statements.map((st, i) => st.key || letters[i]);
        const order = shuffleOpts ? shuffle([0, 1, 2, 3]) : [0, 1, 2, 3];
        cq.statements = order.map((origPos, dispPos) => ({
          key: letters[dispPos],
          text: q.statements[origPos].text
        }));
        meta.tfKeyMap = {};
        order.forEach((origPos, dispPos) => { meta.tfKeyMap[letters[dispPos]] = origKeys[origPos]; });
      }
      clientQuestions.push(cq);
      sessionItems.push(meta);
    });

    const sessionId = `SES_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const sessionRecord = {
      sessionId,
      examCode,
      studentName: studentName.trim(),
      className,
      studentKey,
      assignmentId: assignmentId || "",
      assignmentTitle,
      assignmentMode,
      scopeLabel,
      difficulty,
      hideAnswersUntilClose,
      closeAt,
      totalSec: durationMin * 60,
      serverStartAt: Date.now(),
      submitted: false,
      items: sessionItems
    };

    await fbFetch(env, `exam_sessions/${encodeURIComponent(sessionId)}.json`, "PUT", sessionRecord);

    return jsonRes({
      ok: true,
      sessionId,
      examCode,
      scopeLabel,
      difficulty,
      assignmentId: assignmentId || "",
      assignmentTitle,
      assignmentMode,
      hideAnswersUntilClose,
      closeAt,
      proctor,
      totalSec: durationMin * 60,
      questions: clientQuestions
    });
  }

  // 4.7 Nộp bài & Chấm điểm 100% trên máy chủ (đọc kho từ Cache 24h, không tải lại Firebase)
  if (path === "/api/submit-exam" && request.method === "POST") {
    const body = await request.json();
    const { sessionId, answers = {}, questionTimes = {}, integrity = {} } = body || {};
    if (!sessionId) return jsonRes({ ok: false, error: "Thiếu mã phiên thi sessionId." }, 400);

    const [session, bundle] = await Promise.all([
      fbFetch(env, `exam_sessions/${encodeURIComponent(sessionId)}.json`),
      getBankBundle(env, ctx, false)
    ]);
    if (!session) return jsonRes({ ok: false, error: "Phiên thi không tồn tại hoặc đã hết hạn." }, 404);
    if (session.submitted) return jsonRes({ ok: false, error: "Phiên thi này đã được nộp trước đó." }, 409);

    const bankMap = new Map(bundle.items.map(q => [q.id, q]));

    const serverElapsedSec = Math.max(1, Math.round((Date.now() - Number(session.serverStartAt || Date.now())) / 1000));
    const overTimeSec = Math.max(0, serverElapsedSec - (Number(session.totalSec || 1200) + 25));

    let rawScore = 0;
    let maxRawScore = 0;
    let totalExpectedSec = 0;
    const partScores = { mcq: { earned: 0, max: 0 }, tf: { earned: 0, max: 0 }, short: { earned: 0, max: 0 } };
    const details = [];
    const reviewItems = [];

    (session.items || []).forEach(item => {
      const q = bankMap.get(item.id);
      if (!q) return;
      const ans = answers[q.id];
      const graded = gradeQuestionServer(q, ans, item);
      rawScore += graded.earned;
      maxRawScore += graded.max;
      const pb = partScores[q.type] || partScores.mcq;
      pb.earned = Number((pb.earned + graded.earned).toFixed(2));
      pb.max = Number((pb.max + graded.max).toFixed(2));

      const expectedSec = getExpectedSec(q);
      totalExpectedSec += expectedSec;
      const qTimeSec = Math.max(0, Math.round(Number(questionTimes[q.id] || 0)));

      details.push({
        questionId: q.id,
        chapter: q.chapter,
        topic: q.topic || "",
        level: q.level || "Hiểu",
        type: q.type,
        isRealWorld: Boolean(q.isRealWorld),
        stem: q.stem,
        image: q.image && !String(q.image).startsWith("data:") ? q.image : "",
        studentText: graded.studentText,
        correctText: graded.correctText,
        selectedOrigIdx: graded.selectedOrigIdx,
        tfOrigAnswers: graded.tfOrigAnswers || null,
        errorCode: graded.errorCode || "",
        errorGroup: graded.errorGroup || "",
        wrongErrorCodes: graded.wrongErrorCodes || [],
        timeSpentSec: qTimeSec,
        expectedSec,
        earned: Number(graded.earned.toFixed(2)),
        max: graded.max,
        isCorrect: graded.isCorrect
      });

      reviewItems.push({
        question: { ...stripAnswersForClient(q), explanation: q.explanation || "" },
        result: graded
      });
    });

    rawScore = Number(rawScore.toFixed(2));
    maxRawScore = Number(maxRawScore.toFixed(2));
    const score10 = maxRawScore > 0 ? Number(((rawScore / maxRawScore) * 10).toFixed(2)) : 0;

    const speedRatio = totalExpectedSec > 0 ? Number((serverElapsedSec / totalExpectedSec).toFixed(2)) : 1;
    const flags = Array.isArray(integrity.flags) ? [...integrity.flags] : [];
    let trustScore = typeof integrity.trustScore === "number" ? integrity.trustScore : 100;
    if (overTimeSec > 0 && !flags.includes("CLOCK_TAMPER")) {
      flags.push("CLOCK_TAMPER");
      trustScore = Math.max(0, trustScore - 40);
    }
    if (score10 >= 8.0 && details.length >= 5 && speedRatio < 0.25 && !flags.includes("SPEED_HACK_SUSPECT")) {
      flags.push("SPEED_HACK_SUSPECT");
      trustScore = Math.max(0, trustScore - 30);
    }

    const subId = `SUB_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const sig = await signIntegrity(
      env.SIGNING_SECRET,
      `${subId}|${session.examCode}|${session.studentKey}|${score10}|${serverElapsedSec}|${trustScore}`
    );

    const submission = {
      id: subId,
      examCode: session.examCode,
      scopeLabel: session.scopeLabel,
      ...(session.assignmentId ? {
        assignmentId: session.assignmentId,
        assignmentTitle: session.assignmentTitle,
        assignmentMode: session.assignmentMode,
        hideAnswersUntilClose: Boolean(session.hideAnswersUntilClose),
        closeAt: session.closeAt || ""
      } : {}),
      difficulty: session.difficulty || "medium",
      studentName: session.studentName,
      className: session.className,
      studentKey: session.studentKey,
      submittedAt: new Date().toISOString(),
      timeSpentSec: serverElapsedSec,
      totalExpectedSec,
      tabSwitchCount: Number(integrity.leaveCount || 0),
      serverGraded: true,
      integrity: {
        ...integrity,
        version: 4,
        serverGraded: true,
        serverElapsedSec,
        speedRatio,
        trustScore,
        flags: [...new Set(flags)],
        integritySig: sig
      },
      partScores,
      rawScore,
      maxRawScore,
      score10,
      teacherFeedback: "",
      feedbackAt: null,
      aiReport: null,
      details
    };

    await Promise.all([
      fbFetch(env, `submissions/${encodeURIComponent(subId)}.json`, "PUT", submission),
      fbFetch(env, `exam_sessions/${encodeURIComponent(sessionId)}/submitted.json`, "PUT", true)
    ]);

    const reviewLocked = Boolean(
      session.hideAnswersUntilClose && session.closeAt && Date.now() < Date.parse(session.closeAt)
    );

    return jsonRes({
      ok: true,
      reviewLocked,
      submission: reviewLocked
        ? { ...submission, details: submission.details.map(d => ({ ...d, correctText: "🔒 Đang niêm phong" })) }
        : submission,
      reviewItems: reviewLocked ? [] : reviewItems
    });
  }

  return jsonRes({ ok: false, error: "Không tìm thấy endpoint API." }, 404);
}

/* =========================================================================
   5. HÀM CHẤM ĐIỂM CHUẨN CV 7991 + 64 MÃ LỖI PHÍA MÁY CHỦ
========================================================================= */
function gradeQuestionServer(q, ans, sessionItem) {
  const letters = ["A", "B", "C", "D"];
  if (q.type === "mcq") {
    const hasAns = ans !== undefined && ans !== null && ans !== "";
    const dispIdx = hasAns ? Number(ans) : null;
    const origIdx = hasAns
      ? (sessionItem?.optionMap && sessionItem.optionMap[dispIdx] !== undefined ? sessionItem.optionMap[dispIdx] : dispIdx)
      : null;
    const isCorrect = hasAns && origIdx === Number(q.answer);
    const correctDispIdx = sessionItem?.optionMap ? sessionItem.optionMap.indexOf(Number(q.answer)) : Number(q.answer);
    let errCode = "";
    if (!isCorrect) {
      errCode = (q.distractorErrorCodes && origIdx !== null && q.distractorErrorCodes[String(origIdx)]) || q.errorCode || "";
    }
    const gMatch = String(errCode).match(/-(L[1-4])\./);
    return {
      earned: isCorrect ? 0.25 : 0,
      max: 0.25,
      isCorrect,
      selectedOrigIdx: origIdx,
      studentText: hasAns && letters[dispIdx] ? letters[dispIdx] : "(Bỏ trống)",
      correctText: letters[correctDispIdx] || "A",
      errorCode: errCode,
      errorGroup: gMatch ? gMatch[1] : "",
      wrongErrorCodes: errCode ? [errCode] : []
    };
  }
  if (q.type === "tf") {
    const obj = ans && typeof ans === "object" ? ans : {};
    const keyMap = sessionItem?.tfKeyMap || { a: "a", b: "b", c: "c", d: "d" };
    const origStmtMap = new Map((q.statements || []).map(s => [String(s.key), s]));
    let correctCount = 0;
    const stTexts = [];
    const corrTexts = [];
    const tfOrigAnswers = {};
    const wrongCodes = [];

    ["a", "b", "c", "d"].forEach(dispK => {
      const origK = keyMap[dispK] || dispK;
      const st = origStmtMap.get(origK);
      if (!st) return;
      const v = obj[dispK];
      tfOrigAnswers[origK] = v;
      if (v === st.answer) correctCount++;
      else if (st.errorCode && !wrongCodes.includes(st.errorCode)) wrongCodes.push(st.errorCode);
      stTexts.push(`${dispK}-${v === true ? "Đ" : v === false ? "S" : "?"}`);
      corrTexts.push(`${dispK}-${st.answer ? "Đ" : "S"}`);
    });
    const earned = TF_SCORE_TABLE[correctCount] || 0;
    const primary = wrongCodes[0] || (correctCount < 4 ? (q.errorCode || "") : "");
    const gMatch = String(primary).match(/-(L[1-4])\./);
    return {
      earned,
      max: 1.0,
      isCorrect: correctCount === 4,
      selectedOrigIdx: null,
      tfOrigAnswers,
      studentText: stTexts.join(", "),
      correctText: corrTexts.join(", "),
      errorCode: primary,
      errorGroup: gMatch ? gMatch[1] : "",
      wrongErrorCodes: wrongCodes.length ? wrongCodes : (primary ? [primary] : [])
    };
  }
  if (q.type === "short") {
    const val = parseVnNum(ans);
    const tol = typeof q.tolerance === "number" ? q.tolerance : 0.05;
    const isCorrect = !Number.isNaN(val) && Math.abs(val - Number(q.answer)) <= tol;
    const errCode = isCorrect ? "" : (q.errorCode || "");
    const gMatch = String(errCode).match(/-(L[1-4])\./);
    return {
      earned: isCorrect ? 0.25 : 0,
      max: 0.25,
      isCorrect,
      selectedOrigIdx: null,
      studentText: ans !== undefined && String(ans).trim() !== "" ? String(ans).trim() : "(Bỏ trống)",
      correctText: `${q.answer}${q.unit ? " " + q.unit : ""}`,
      errorCode: errCode,
      errorGroup: gMatch ? gMatch[1] : "",
      wrongErrorCodes: errCode ? [errCode] : []
    };
  }
  return { earned: 0, max: 0, isCorrect: false, selectedOrigIdx: null, studentText: "-", correctText: "-" };
}
