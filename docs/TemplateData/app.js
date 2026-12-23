import { firebaseConfig, eventId, rulesetVersion } from "./firebase-config.js";

let initializeApp, getAuth, onAuthStateChanged, signInAnonymously;
let getFirestore, doc, getDoc, setDoc, runTransaction, serverTimestamp, collection, addDoc, query, where, orderBy, limit, getDocs, getAggregateFromServer, sum;

async function loadFirebaseSdk() {
  const [app, authSdk, firestoreSdk] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/12.10.0/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/12.10.0/firebase-auth.js"),
    import("https://www.gstatic.com/firebasejs/12.10.0/firebase-firestore.js")
  ]);
  ({ initializeApp } = app);
  ({ getAuth, onAuthStateChanged, signInAnonymously } = authSdk);
  ({ getFirestore, doc, getDoc, setDoc, runTransaction, serverTimestamp, collection, addDoc, query, where, orderBy, limit, getDocs, getAggregateFromServer, sum } = firestoreSdk);
}

const gate = document.querySelector("#gate");
const game = document.querySelector("#game");
const gateMessage = document.querySelector("#gate-message");
const startButton = document.querySelector("#start-button");
const loading = document.querySelector("#loading");
const progress = document.querySelector("#progress");
const canvas = document.querySelector("#unity-canvas");
const mentorModal = document.querySelector("#mentor-modal");
const mentorVideo = document.querySelector("#mentor-video");
const mentorStatus = document.querySelector("#mentor-status");
const debugModal = document.querySelector("#debug-modal");
const debugStatus = document.querySelector("#debug-status");
const debugGoal = document.querySelector("#debug-goal");
const debugCoopState = document.querySelector("#debug-coop-state");
const nicknameModal = document.querySelector("#nickname-modal");
const nicknameInput = document.querySelector("#nickname-input");

let auth;
let db;
let currentUser;
let unityInstance;
let motionListenerAttached = false;
let resolveNickname;
let accessGranted = false;
let firebaseReadyPromise;

const isLocalPreview = ["localhost", "127.0.0.1"].includes(location.hostname);
const isConfigured = ["apiKey", "authDomain", "projectId", "appId"].every(key =>
  firebaseConfig[key] && firebaseConfig[key] !== "REPLACE_ME");

function notifyUnity(method, value) {
  if (unityInstance) unityInstance.SendMessage("FaceShootingApp", method, value);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function showStartupError(error) {
  const message = errorMessage(error);
  const firstLine = message.split(/\r?\n/u)[0].slice(0, 300);
  loading.classList.add("loading-error");
  loading.textContent = `ゲームの起動に失敗しました。\n${firstLine}\n\n詳細:\n${error?.stack || message}`;
}

function showError(error) {
  const message = errorMessage(error);
  if (unityInstance) notifyUnity("OnBridgeError", message);
  else gateMessage.textContent = message;
}

function removeCodeFromUrl() {
  const url = new URL(location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  params.delete("eventAccess");
  url.hash = params.toString();
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function ensureUser() {
  const existing = await new Promise((resolve, reject) => {
    let unsubscribe;
    unsubscribe = onAuthStateChanged(auth, user => {
      queueMicrotask(() => unsubscribe?.());
      resolve(user);
    }, reject);
  });
  currentUser = existing ?? (await signInAnonymously(auth)).user;
  return currentUser;
}

async function activeCode(codeHash) {
  const snapshot = await getDoc(doc(db, "eventAccessCodes", codeHash));
  return snapshot.exists() && snapshot.data().active === true;
}

async function hasEventAccess() {
  const grant = await getDoc(doc(db, "eventAccessGrants", currentUser.uid));
  return grant.exists() && typeof grant.data().codeHash === "string" && await activeCode(grant.data().codeHash);
}

async function grantEventAccess(rawCode) {
  if (rawCode.length < 32 || rawCode.length > 128) return false;
  const codeHash = await sha256(rawCode);
  if (!(await activeCode(codeHash))) return false;
  const grantRef = doc(db, "eventAccessGrants", currentUser.uid);
  const previous = await getDoc(grantRef);
  if (previous.exists()) return previous.data().codeHash === codeHash;
  await setDoc(grantRef, { codeHash, grantedAt: serverTimestamp() });
  removeCodeFromUrl();
  return true;
}

async function ensureFirebaseReady() {
  if (!firebaseReadyPromise) {
    firebaseReadyPromise = (async () => {
      await loadFirebaseSdk();
      const app = initializeApp(firebaseConfig);
      auth = getAuth(app);
      db = getFirestore(app);
      await ensureUser();
    })();
  }
  try { await firebaseReadyPromise; }
  catch (error) { firebaseReadyPromise = null; throw error; }
}

async function checkGate() {
  if (!isConfigured) {
    if (isLocalPreview) {
      gateMessage.textContent = "ローカル試作モードです。ランキングへの接続はありません。";
      accessGranted = true;
      startButton.hidden = false;
      return;
    }
    gateMessage.textContent = "Firebase の Web 設定値が未設定です。管理者に連絡してください。";
    return;
  }
  const rawCode = new URLSearchParams(location.hash.slice(1)).get("eventAccess");
  gateMessage.textContent = rawCode ? "入場QRを確認しています…" : "入場状態を確認しています…";
  await ensureFirebaseReady();
  let allowed = await hasEventAccess();
  if (allowed && rawCode) removeCodeFromUrl();
  if (!allowed && rawCode) allowed = await grantEventAccess(rawCode);
  if (!allowed) {
    accessGranted = false;
    startButton.hidden = true;
    gateMessage.textContent = rawCode
      ? "この入場QRは無効です。会場にある最新のQRを読み取ってください。"
      : "会場にある入場QRをスマートフォンの標準カメラで読み取ってください。";
    return;
  }
  accessGranted = true;
  gateMessage.textContent = "入場できました。立ち止まって周囲を確認してから始めてください。";
  startButton.hidden = false;
}

function normalizeAngle(degrees) {
  return ((degrees + 180) % 360 + 360) % 360 - 180;
}

function multiplyQuaternion(a, b) {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  };
}

function axisQuaternion(axis, radians) {
  const half = radians * .5;
  const sine = Math.sin(half);
  return { x: axis === "x" ? sine : 0, y: axis === "y" ? sine : 0,
    z: axis === "z" ? sine : 0, w: Math.cos(half) };
}

// DeviceOrientation angles describe a device, not the rear camera. Convert the
// complete orientation to the camera's forward direction before finding yaw/pitch.
function rearCameraDirection(alpha, beta, gamma) {
  const radians = Math.PI / 180;
  let rotation = multiplyQuaternion(axisQuaternion("y", alpha * radians),
    axisQuaternion("x", beta * radians));
  rotation = multiplyQuaternion(rotation, axisQuaternion("z", -gamma * radians));
  rotation = multiplyQuaternion(rotation, axisQuaternion("x", -Math.PI / 2));
  const screenAngle = window.screen?.orientation?.angle ?? window.orientation ?? 0;
  rotation = multiplyQuaternion(rotation, axisQuaternion("z", -screenAngle * radians));
  const { x, y, z, w } = rotation;
  const forwardX = -2 * (x * z + w * y);
  const forwardY = -2 * (y * z - w * x);
  const forwardZ = -1 + 2 * (x * x + y * y);
  const pitch = Math.atan2(forwardY, Math.hypot(forwardX, forwardZ)) / radians;
  // Close to straight up/down, the camera forward has almost no horizontal
  // component. Use the screen-top direction for a stable world-Y heading.
  const upX = 2 * (x * y - w * z);
  const upZ = 2 * (y * z + w * x);
  const headingX = Math.abs(pitch) > 75 ? upX * (pitch < 0 ? 1 : -1) : forwardX;
  const headingZ = Math.abs(pitch) > 75 ? upZ * (pitch < 0 ? 1 : -1) : forwardZ;
  return { yaw: Math.atan2(headingX, -headingZ) / radians, pitch };
}

function onOrientation(event) {
  if (event.alpha == null || event.beta == null || event.gamma == null) return;
  const direction = rearCameraDirection(event.alpha, event.beta, event.gamma);
  // Unity recentres heading when the run begins. Pitch stays aligned to gravity.
  notifyUnity("OnMotionUpdate", `${normalizeAngle(direction.yaw).toFixed(2)},${direction.pitch.toFixed(2)}`);
}

async function requestMotion() {
  try {
    if (!window.DeviceOrientationEvent) throw new Error("端末の向きが使えません。タッチ操作で遊べます。");
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
      const result = await DeviceOrientationEvent.requestPermission();
      if (result !== "granted") throw new Error("動きの利用が許可されませんでした。タッチ操作で遊べます。");
    }
    if (!motionListenerAttached) {
      window.addEventListener("deviceorientation", onOrientation);
      motionListenerAttached = true;
    }
    return true;
  } catch (error) {
    showError(error);
    return false;
  }
}

function loadUnity() {
  gate.hidden = true;
  game.hidden = false;
  const script = document.createElement("script");
  script.src = window.FaceShootingUnityBuild.loaderUrl;
  script.onload = async () => {
    try {
      const config = window.FaceShootingUnityBuild;
      unityInstance = await createUnityInstance(canvas, {
        dataUrl: config.dataUrl,
        frameworkUrl: config.frameworkUrl,
        codeUrl: config.codeUrl,
        streamingAssetsUrl: config.streamingAssetsUrl,
        companyName: config.companyName,
        productName: config.productName,
        productVersion: config.productVersion,
        devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2)
      }, fraction => { progress.textContent = `${Math.round(fraction * 100)}%`; });
      loading.hidden = true;
      window.FaceShootingBridge.unityInstance = unityInstance;
      requestMentorState();
      loadCoopState(0);
    } catch (error) {
      showStartupError(error);
    }
  };
  script.onerror = () => showStartupError(new Error("WebGL の読み込みファイルを取得できませんでした。"));
  document.body.appendChild(script);
}

function scoreCollection() {
  return collection(db, "events", eventId, "rulesets", rulesetVersion, "scores");
}

function validateScore(result) {
  const nickname = String(result.nickname ?? "").trim();
  if (nickname.length < 1 || nickname.length > 12 || /[\r\n<>]/u.test(nickname)) throw new Error("名前は1〜12文字で入力してください。");
  const score = Number(result.score);
  const clearedStages = Number(result.clearedStages);
  const elapsedMs = Number(result.elapsedMs);
  const controlMode = result.controlMode;
  if (!Number.isSafeInteger(score) || score < 0 || score > 1000000) throw new Error("スコアが正しくありません。");
  if (!Number.isSafeInteger(clearedStages) || clearedStages < 0 || clearedStages > 3) throw new Error("ステージ数が正しくありません。");
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > 110000) throw new Error("プレイ時間が正しくありません。");
  if (controlMode !== "motion" && controlMode !== "touch") throw new Error("操作モードが正しくありません。");
  return { nickname, score, clearedStages, elapsedMs, controlMode };
}

async function submitScore(json) {
  try {
    if (!db || !currentUser || !(await hasEventAccess())) throw new Error("会場QRから入場してください。");
    const payload = JSON.parse(json);
    if (!String(payload.nickname ?? "").trim()) {
      const nickname = await askNickname();
      if (nickname === null) { notifyUnity("OnBridgeError", "ランキング登録を取り消しました。"); return; }
      payload.nickname = nickname;
    }
    const result = validateScore(payload);
    const record = await addDoc(scoreCollection(), { ...result, createdAt: serverTimestamp() });
    notifyUnity("OnScoreSubmitted", JSON.stringify({ ok: true, id: record.id }));
  } catch (error) { showError(error); }
}

function askNickname() {
  if (resolveNickname) return Promise.reject(new Error("名前の入力中です。"));
  nicknameInput.value = "";
  nicknameComposing = false;
  nicknameCompositionEndedAt = -Infinity;
  nicknameModal.hidden = false;
  // iOS only opens the keyboard reliably after the player taps the native input.
  if (!/iPhone|iPad|iPod/u.test(navigator.userAgent)) nicknameInput.focus({ preventScroll: true });
  return new Promise(resolve => { resolveNickname = resolve; });
}

function closeNickname(value) {
  nicknameInput.blur();
  nicknameModal.hidden = true;
  const resolve = resolveNickname;
  resolveNickname = null;
  resolve?.(value);
}

let nicknameComposing = false;
let nicknameCompositionEndedAt = -Infinity;
// Register before Unity's loader so WebGL cannot consume native input/IME events.
for (const type of ["keydown", "keyup", "keypress", "beforeinput", "input", "compositionstart", "compositionupdate", "compositionend"]) {
  window.addEventListener(type, event => {
    if (nicknameModal.hidden || (document.activeElement !== nicknameInput && event.target !== nicknameInput)) return;
    if (type === "compositionstart") nicknameComposing = true;
    if (type === "compositionend") {
      nicknameComposing = false;
      nicknameCompositionEndedAt = performance.now();
    }
    if (type === "keydown" && event.key === "Enter" && !event.isComposing && !nicknameComposing &&
        event.keyCode !== 229 && performance.now() - nicknameCompositionEndedAt >= 150) {
      event.preventDefault();
      document.querySelector("#nickname-confirm").click();
    }
    event.stopImmediatePropagation();
  }, true);
}
document.querySelector("#nickname-cancel").addEventListener("click", () => closeNickname(null));
document.querySelector("#nickname-confirm").addEventListener("click", () => {
  if (nicknameComposing) return;
  const name = nicknameInput.value.trim();
  if (name.length === 0) { nicknameInput.focus(); return; }
  closeNickname(name);
});
async function loadLeaderboard(request) {
  const [board, requestIdText] = request.split("|");
  const requestId = Number(requestIdText);
  try {
    if (!db || !currentUser || !(await hasEventAccess())) throw new Error("会場QRから入場してください。");
    if (board !== "all" || !Number.isSafeInteger(requestId)) throw new Error("ランキングの指定が正しくありません。");
    const result = await getDocs(query(scoreCollection(),
      orderBy("score", "desc"),
      limit(20)));
    const records = result.docs.map(item => ({ id: item.id, ...item.data(), createdAt: item.data().createdAt?.toDate?.().toISOString() ?? "" }));
    notifyUnity("OnLeaderboardLoaded", JSON.stringify({ mode: board, requestId, entries: records }));
  } catch (error) {
    notifyUnity("OnLeaderboardLoaded", JSON.stringify({ mode: board, requestId, error: errorMessage(error), entries: [] }));
  }
}

const mentorStorageKey = `santa-panic:${eventId}:mentors`;
let scannerStream = null;
let scannerActive = false;
let scanTimer = null;
let mentorUnlockBusy = false;
let lastScannedCode = "";
let lastScanAt = 0;

function readMentorState() {
  try {
    const data = JSON.parse(localStorage.getItem(mentorStorageKey) || "{}");
    return {
      unlocked: Array.isArray(data.unlocked) ? data.unlocked.filter(x => typeof x === "string") : [],
      played: Array.isArray(data.played) ? data.played.filter(x => typeof x === "string") : []
    };
  } catch { return { unlocked: [], played: [] }; }
}

function saveMentorState(state) {
  localStorage.setItem(mentorStorageKey, JSON.stringify(state));
  requestMentorState();
}

function requestMentorState() {
  notifyUnity("OnMentorState", JSON.stringify(readMentorState()));
}

function markMentorPlayed(mentorId) {
  const state = readMentorState();
  if (!state.unlocked.includes(mentorId) || state.played.includes(mentorId)) return;
  state.played.push(mentorId);
  try { saveMentorState(state); } catch (error) { showError(error); }
}

function mentorCodeFromUrl(value) {
  const url = new URL(value, location.href);
  if (url.origin !== location.origin || url.pathname !== location.pathname)
    throw new Error("このゲームのメンターQRを読み取ってください。");
  return new URLSearchParams(url.hash.slice(1)).get("mentor");
}

function mentorScanDimensions(width, height) {
  // The entry code and mentor code share one QR. At 320 px, its small modules
  // disappear whenever the card occupies only part of the camera view.
  const scale = Math.min(1, 1280 / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)) };
}

function removeMentorCodeFromUrl() {
  const url = new URL(location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  params.delete("mentor");
  url.hash = params.toString();
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

async function unlockMentor(rawCode) {
  if (mentorUnlockBusy) return;
  mentorUnlockBusy = true;
  try {
    if (!accessGranted || !db || !currentUser || !(await hasEventAccess()))
      throw new Error("先に会場の入場QRから入ってください。");
    if (!rawCode || rawCode.length < 32 || rawCode.length > 128)
      throw new Error("このメンターQRは無効です。");
    const snapshot = await getDoc(doc(db, "mentorUnlockCodes", await sha256(rawCode)));
    const data = snapshot.data();
    if (!snapshot.exists() || data.active !== true || data.eventId !== eventId ||
        typeof data.mentorId !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(data.mentorId))
      throw new Error("このメンターQRは無効です。");
    const state = readMentorState();
    if (!state.unlocked.includes(data.mentorId)) {
      state.unlocked.push(data.mentorId);
      saveMentorState(state);
    } else requestMentorState();
    mentorStatus.textContent = `${data.mentorId} を解放しました！`;
    stopMentorScanner();
    removeMentorCodeFromUrl();
    return true;
  } catch (error) {
    const message = error?.code === "permission-denied"
      ? "メンターQRを読む権限がありません。Firestoreルールの公開を管理者に確認してください。"
      : errorMessage(error);
    mentorStatus.textContent = message;
    if (mentorModal.hidden) showError(new Error(message));
    return false;
  } finally { mentorUnlockBusy = false; }
}

async function unlockMentorFromHash() {
  const rawCode = new URLSearchParams(location.hash.slice(1)).get("mentor");
  if (rawCode && accessGranted) await unlockMentor(rawCode);
}

function stopMentorScanner() {
  scannerActive = false;
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = null;
  scannerStream?.getTracks().forEach(track => track.stop());
  scannerStream = null;
  mentorVideo.srcObject = null;
  mentorModal.hidden = true;
}

async function openMentorScanner() {
  if (scannerActive) return;
  mentorModal.hidden = false;
  mentorStatus.textContent = "カメラを起動しています…";
  try {
    if (typeof window.jsQR !== "function") throw new Error("QR読み取り機能を読み込めませんでした。");
    scannerStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 },
        height: { ideal: 1080 } }, audio: false
    });
    mentorVideo.srcObject = scannerStream;
    await mentorVideo.play();
    scannerActive = true;
    mentorStatus.textContent = "メンターQRを画面中央に大きく映してください。";
    const scanCanvas = document.createElement("canvas");
    const context = scanCanvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("カメラ画像を読み取れませんでした。");
    let scanCount = 0;
    const scan = async () => {
      if (!scannerActive) return;
      try {
        if (mentorVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && mentorVideo.videoWidth > 0) {
          // Alternate between the full view and an unscaled centre crop. The
          // crop preserves enough pixels for a small printed QR near the guide.
          const scanCentre = scanCount++ % 2 === 0;
          const side = Math.min(mentorVideo.videoWidth, mentorVideo.videoHeight, 1280);
          const size = scanCentre
            ? { width: side, height: side }
            : mentorScanDimensions(mentorVideo.videoWidth, mentorVideo.videoHeight);
          if (scanCanvas.width !== size.width || scanCanvas.height !== size.height) {
            scanCanvas.width = size.width;
            scanCanvas.height = size.height;
          }
          if (scanCentre) context.drawImage(mentorVideo,
            (mentorVideo.videoWidth - side) / 2, (mentorVideo.videoHeight - side) / 2,
            side, side, 0, 0, side, side);
          else context.drawImage(mentorVideo, 0, 0, size.width, size.height);
          const pixels = context.getImageData(0, 0, size.width, size.height);
          const result = window.jsQR(pixels.data, size.width, size.height);
          if (result) {
            const rawCode = mentorCodeFromUrl(result.data);
            if (rawCode && (rawCode !== lastScannedCode || performance.now() - lastScanAt > 5000)) {
              lastScannedCode = rawCode;
              lastScanAt = performance.now();
              mentorStatus.textContent = "QRを認識しました。登録を確認しています…";
              await unlockMentor(rawCode);
              if (!scannerActive) return;
            }
            else if (!rawCode) mentorStatus.textContent = "メンター用QRを映してください。";
          }
        }
      } catch (error) {
        mentorStatus.textContent = errorMessage(error);
      }
      scanTimer = setTimeout(scan, 250);
    };
    scan();
  } catch (error) {
    mentorStatus.textContent = errorMessage(error);
    scannerStream?.getTracks().forEach(track => track.stop());
    scannerStream = null;
  }
}

const coopConfigRef = () => doc(db, "events", eventId, "coop", "config");
let debugMentorIds = [];
let debugBusy = false;

async function refreshDebugCoopState() {
  const snapshot = await getDoc(coopConfigRef());
  const config = snapshot.data();
  const enabled = config?.enabled === true;
  const canEdit = config?.debugControlsEnabled !== false;
  debugCoopState.textContent = snapshot.exists()
    ? `${enabled ? "実施中" : "停止中"}・集計ID: ${config.seasonId || "未設定"}`
    : "未開始。開始ボタンで集計を作ります。";
  if (Number.isSafeInteger(config?.goalScore)) debugGoal.value = String(config.goalScore);
  for (const button of debugModal.querySelectorAll("[data-debug-action]"))
    button.disabled = !canEdit;
  if (!canEdit) debugStatus.textContent = "この端末からの協力戦設定変更は終了しています。";
}

async function openDebugPanel(idsCsv) {
  debugMentorIds = idsCsv.split(",").filter(id => /^[a-z0-9][a-z0-9-]{0,39}$/u.test(id));
  debugModal.hidden = false;
  debugStatus.textContent = "";
  try {
    await ensureFirebaseReady();
    await refreshDebugCoopState();
  } catch (error) { debugStatus.textContent = errorMessage(error); }
}

function debugMentors(unlock) {
  const state = readMentorState();
  state.unlocked = unlock ? [...debugMentorIds] : [];
  if (!unlock) state.played = [];
  try {
    saveMentorState(state);
    debugStatus.textContent = unlock ? "この端末で全メンターを解放しました。" : "この端末の解放をすべて隠しました。";
  } catch (error) { debugStatus.textContent = errorMessage(error); }
}

function debugUnlockAllProfiles() {
  const state = readMentorState();
  state.unlocked = [...new Set([...state.unlocked, ...debugMentorIds])];
  state.played = [...new Set([...state.played, ...debugMentorIds])];
  try {
    saveMentorState(state);
    debugStatus.textContent = "この端末で全メンターのプロフィールを解放しました。";
  } catch (error) { debugStatus.textContent = errorMessage(error); }
}

async function changeCoopConfig(action) {
  if (debugBusy) return;
  if (action === "reset" && !window.confirm("協力戦の表示合計を0から始めます。以前の記録は残ります。続けますか？")) return;
  debugBusy = true;
  debugStatus.textContent = "設定を保存しています…";
  try {
    if (!accessGranted || !db || !currentUser || !(await hasEventAccess()))
      throw new Error("会場QRから入場してください。");
    const proposedGoal = Number(debugGoal.value);
    if (action === "goal" && (!Number.isSafeInteger(proposedGoal) || proposedGoal < 1 || proposedGoal > 1000000000))
      throw new Error("目標スコアは1～10億の整数にしてください。");
    await runTransaction(db, async transaction => {
      const reference = coopConfigRef();
      const snapshot = await transaction.get(reference);
      const previous = snapshot.data() || {};
      if (previous.debugControlsEnabled === false)
        throw new Error("協力戦の管理操作は終了しています。");
      const oldSeason = typeof previous.seasonId === "string" && /^[a-z0-9-]{1,40}$/u.test(previous.seasonId)
        ? previous.seasonId : "xmas-" + crypto.randomUUID().slice(0, 12);
      const seasonId = action === "reset" ? "xmas-" + crypto.randomUUID().slice(0, 12) : oldSeason;
      const goalScore = action === "goal" ? proposedGoal
        : Number.isSafeInteger(previous.goalScore) && previous.goalScore > 0 ? previous.goalScore : 1000000;
      transaction.set(reference, {
        enabled: action === "start" ? true : action === "stop" ? false : previous.enabled === true,
        goalScore, seasonId, debugControlsEnabled: true
      });
    });
    debugStatus.textContent = action === "reset" ? "合計を0から始めました。" : "協力戦の設定を保存しました。";
    await refreshDebugCoopState();
    await loadCoopState(0);
  } catch (error) { debugStatus.textContent = errorMessage(error); }
  finally { debugBusy = false; }
}

async function loadCoopState(requestId) {
  const response = { requestId, enabled: false, goalScore: 0, totalScore: 0, error: "" };
  try {
    if (!db || !currentUser || !(await hasEventAccess())) throw new Error("会場QRから入場してください。");
    const snapshot = await getDoc(coopConfigRef());
    const config = snapshot.data();
    if (snapshot.exists() && config.enabled === true &&
        Number.isSafeInteger(config.goalScore) && config.goalScore > 0 &&
        typeof config.seasonId === "string" && /^[a-z0-9-]{1,40}$/u.test(config.seasonId)) {
      response.enabled = true;
      response.goalScore = config.goalScore;
      if (requestId > 0) {
        const runs = collection(db, "events", eventId, "coopSeasons", config.seasonId, "runs");
        const aggregate = await getAggregateFromServer(runs, { totalScore: sum("score") });
        response.totalScore = aggregate.data().totalScore ?? 0;
      }
    }
  } catch (error) { response.error = errorMessage(error); }
  notifyUnity("OnCoopState", JSON.stringify(response));
}

async function submitCoopRun(json) {
  try {
    if (!db || !currentUser || !(await hasEventAccess())) return;
    const run = JSON.parse(json);
    if (!/^[0-9a-f]{32}$/u.test(run.runId) ||
        !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(run.mentorId) ||
        !Number.isSafeInteger(run.score) || run.score < 0 || run.score > 1000000) return;
    const configSnapshot = await getDoc(coopConfigRef());
    const config = configSnapshot.data();
    if (!configSnapshot.exists() || config.enabled !== true ||
        typeof config.seasonId !== "string" || !/^[a-z0-9-]{1,40}$/u.test(config.seasonId)) return;
    const runRef = doc(db, "events", eventId, "coopSeasons", config.seasonId,
      "runs", `${currentUser.uid}_${run.runId}`);
    await setDoc(runRef, { uid: currentUser.uid, mentorId: run.mentorId,
      score: run.score, createdAt: serverTimestamp() });
  } catch (error) { notifyUnity("OnCoopSubmissionError", errorMessage(error)); }
}

document.querySelector("#mentor-close").addEventListener("click", stopMentorScanner);
document.querySelector("#debug-close").addEventListener("click", () => { debugModal.hidden = true; });
document.querySelector("#debug-unlock-all").addEventListener("click", () => debugMentors(true));
document.querySelector("#debug-profile-all").addEventListener("click", debugUnlockAllProfiles);
document.querySelector("#debug-hide-all").addEventListener("click", () => debugMentors(false));
for (const button of debugModal.querySelectorAll("[data-debug-action]"))
  button.addEventListener("click", () => changeCoopConfig(button.dataset.debugAction));
window.FaceShootingBridge = { requestMotion, submitScore, loadLeaderboard,
  requestMentorState, openMentorScanner, openDebugPanel, markMentorPlayed, loadCoopState, submitCoopRun,
  getAccessState: () => accessGranted, unityInstance: null };
startButton.addEventListener("click", async () => { await requestMotion(); loadUnity(); });
let gateCheckQueue = Promise.resolve();
function queueGateCheck() {
  gateCheckQueue = gateCheckQueue.then(checkGate, checkGate).then(unlockMentorFromHash).catch(showError);
}
window.addEventListener("hashchange", queueGateCheck);
window.addEventListener("pageshow", event => { if (event.persisted) queueGateCheck(); });
queueGateCheck();

