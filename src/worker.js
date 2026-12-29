/**
 * VẬT LÝ 12 MASTER — SERVERLESS PROCTOR & GRADER (CẤP ĐỘ 2)
 * Chạy trên Cloudflare Workers | Chống lộ đáp án, chống sửa đồng hồ & giả mạo điểm 100%
 */

const TF_SCORE_TABLE = { 0: 0, 1: 0.1, 2: 0.25, 3: 0.5, 4: 1.0 };
const MISSING_IMG_TAG = "[CẦN BỔ SUNG HÌNH/BẢNG]";
const DIFF_WEIGHTS = {
  easy:     { "Biết": 0.65, "Hiểu": 0.30, "Vận dụng": 0.05, "Vận dụng cao": 0.00 },
  medium:   { "Biết": 0.40, "Hiểu": 0.30, "Vận dụng": 0.25, "Vận dụng cao": 0.05 },
  hard:     { "Biết": 0.10, "Hiểu": 0.25, "Vận dụng": 0.40, "Vận dụng cao": 0.25 },
  olympiad: { "Biết": 0.00, "Hiểu": 0.15, "Vận dụng": 0.35, "Vận dụng cao": 0.50 }
};

// Bộ nhớ đệm ngắn trong Worker Isolate giúp phản hồi nhanh và giảm tải Firebase
let botAuthCache = { idToken: "", expiresAt: 0 };
let bankCache = { items: null, loadedAt: 0 };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        return jsonRes({ ok: false, error: err?.message || "Lỗi máy chủ nội bộ" }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  }
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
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

async function getFullBank(env, forceRefresh = false) {
  if (!forceRefresh && bankCache.items && Date.now() - bankCache.loadedAt < 30000) {
    return bankCache.items;
  }
  const raw = await fbFetch(env, "question_bank.json");
  const arr = raw && typeof raw === "object"
    ? (Array.isArray(raw) ? raw : Object.values(raw)).filter(q => q && typeof q === "object" && q.stem && q.type)
    : [];
  bankCache = { items: arr, loadedAt: Date.now() };
  return arr;
}

/* =========================================================================
   2. TIỆN ÍCH CẮT SẠCH ĐÁP ÁN, LỌC CÂU & TRỘN ĐỀ PHÍA MÁY CHỦ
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

async function getLockedQuestionIds(env) {
  const locked = new Set();
  const raw = await fbFetch(env, "assignments.json").catch(() => null);
  if (!raw || typeof raw !== "object") return locked;
  const now = Date.now();
  Object.values(raw).forEach(asg => {
    if (!asg || !asg.hideAnswersUntilClose || asg.manualUnlockReview) return;
    const openMs = asg.openAt ? Date.parse(asg.openAt) : null;
    const closeMs = asg.closeAt ? Date.parse(asg.closeAt) : null;
    if (openMs && !Number.isNaN(openMs) && now < openMs) return;
    if (closeMs && !Number.isNaN(closeMs) && now > closeMs) return;
    (asg.questionIds || []).forEach(id => locked.add(id));
  });
  return locked;
}

async function signIntegrity(secret, payloadStr) {
  const data = new TextEncoder().encode(`${secret || "VL12_SRV"}|${payloadStr}`);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return "srv256:" + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

/* =========================================================================
   3. BỘ ĐỊNH TUYẾN API (/api/health, /bank-public, /check-practice, /start-exam, /submit-exam)
========================================================================= */
async function handleApi(request, env, url) {
  const path = url.pathname;

  // 3.1 Kiểm tra sức khỏe máy chủ & kết nối Bot Firebase
  if (path === "/api/health" && request.method === "GET") {
    const bank = await getFullBank(env, true);
    return jsonRes({
      ok: true,
      mode: "Cloudflare Workers Serverless Level 2",
      bankCount: bank.length,
      serverTime: new Date().toISOString()
    });
  }

  // 3.2 Trả kho câu hỏi ĐÃ CẮT SẠCH ĐÁP ÁN cho học sinh
  if (path === "/api/bank-public" && request.method === "GET") {
    const [bank, lockedIds] = await Promise.all([getFullBank(env), getLockedQuestionIds(env)]);
    const cleanList = bank
      .filter(q => !lockedIds.has(q.id))
      .map(stripAnswersForClient);
    return jsonRes({ ok: true, hiddenLockedCount: bank.length - cleanList.length, questions: cleanList });
  }

  // 3.3 Kiểm tra 1 câu ở chế độ Luyện tập tự do (tự chặn nếu đang khóa Luyện tập hoặc câu niêm phong)
  if (path === "/api/check-practice" && request.method === "POST") {
    const body = await request.json();
    const { questionId, answer } = body || {};
    const [settings, lockedIds, bank] = await Promise.all([
      fbFetch(env, "app_settings.json").catch(() => ({})),
      getLockedQuestionIds(env),
      getFullBank(env)
    ]);
    if (settings && settings.lockPracticeTab) {
      return jsonRes({ ok: false, error: "Giáo viên đang khóa mục Luyện tập tự do trong giờ kiểm tra." }, 403);
    }
    if (lockedIds.has(questionId)) {
      return jsonRes({ ok: false, error: "Câu hỏi này đang nằm trong đề kiểm tra niêm phong đáp án." }, 403);
    }
    const q = bank.find(x => x.id === questionId);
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

  // 3.4 Bắt đầu phiên thi: trộn đề phía máy chủ, lưu bản đồ trộn bí mật vào /exam_sessions
  if (path === "/api/start-exam" && request.method === "POST") {
    const body = await request.json();
    const { studentName, className, assignmentId, matrix } = body || {};
    if (!studentName || !className) {
      return jsonRes({ ok: false, error: "Thiếu họ tên hoặc lớp học sinh." }, 400);
    }
    const studentKey = normalizeStudentKey(className, studentName);
    const bank = await getFullBank(env);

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
      const asg = await fbFetch(env, `assignments/${encodeURIComponent(assignmentId)}.json`);
      if (!asg) return jsonRes({ ok: false, error: "Không tìm thấy Đề GV giao." }, 404);

      // Chặn học sinh khác mở phiếu bổ trợ cá nhân hóa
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

      // Kiểm tra maxAttempts trực tiếp phía máy chủ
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

    // Trộn phương án & lưu bản đồ ánh xạ bí mật trên máy chủ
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

  // 3.5 Nộp bài & Chấm điểm 100% trên máy chủ (Chống sửa điểm & sửa đồng hồ tuyệt đối)
  if (path === "/api/submit-exam" && request.method === "POST") {
    const body = await request.json();
    const { sessionId, answers = {}, questionTimes = {}, integrity = {} } = body || {};
    if (!sessionId) return jsonRes({ ok: false, error: "Thiếu mã phiên thi sessionId." }, 400);

    const session = await fbFetch(env, `exam_sessions/${encodeURIComponent(sessionId)}.json`);
    if (!session) return jsonRes({ ok: false, error: "Phiên thi không tồn tại hoặc đã hết hạn." }, 404);
    if (session.submitted) return jsonRes({ ok: false, error: "Phiên thi này đã được nộp trước đó." }, 409);

    const bank = await getFullBank(env);
    const bankMap = new Map(bank.map(q => [q.id, q]));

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

    // Tính chỉ số tốc độ & độ tin cậy dựa trên ĐỒNG HỒ MÁY CHỦ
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

    // Nếu đề đang niêm phong đáp án -> TUYỆT ĐỐI không gửi đáp án & lời giải về trình duyệt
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
   4. HÀM CHẤM ĐIỂM CHUẨN CV 7991 + 64 MÃ LỖI PHÍA MÁY CHỦ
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
