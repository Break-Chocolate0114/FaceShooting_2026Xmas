import { firebaseConfig, eventId, rulesetVersion } from "./firebase-config.js";
import { cropTransform, fitFaceToOval, indicesFromConnections, largestFace,
  moveEyeGuides, projectFaceParts } from "./face-auto-fit.mjs";

let initializeApp, getAuth, onAuthStateChanged, signInAnonymously;
let getFirestore, doc, getDoc, setDoc, serverTimestamp, collection, addDoc, query, where, orderBy, limit, getDocs;

async function loadFirebaseSdk() {
  const [app, authSdk, firestoreSdk] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/12.10.0/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/12.10.0/firebase-auth.js"),
    import("https://www.gstatic.com/firebasejs/12.10.0/firebase-firestore.js")
  ]);
  ({ initializeApp } = app);
  ({ getAuth, onAuthStateChanged, signInAnonymously } = authSdk);
  ({ getFirestore, doc, getDoc, setDoc, serverTimestamp, collection, addDoc, query, where, orderBy, limit, getDocs } = firestoreSdk);
}

const gate = document.querySelector("#gate");
const game = document.querySelector("#game");
const gateMessage = document.querySelector("#gate-message");
const startButton = document.querySelector("#start-button");
const loading = document.querySelector("#loading");
const progress = document.querySelector("#progress");
const canvas = document.querySelector("#unity-canvas");
const faceModal = document.querySelector("#face-modal");
const cropCanvas = document.querySelector("#crop-canvas");
const cropContext = cropCanvas.getContext("2d");
const cropZoom = document.querySelector("#crop-zoom");
const cropRotation = document.querySelector("#crop-rotation");
const faceError = document.querySelector("#face-error");
const faceConfirm = document.querySelector("#face-confirm");
const faceStatus = document.querySelector("#face-status");
const linkedEyesInput = document.querySelector("#link-eyes");
const mouthWidthInput = document.querySelector("#mouth-width");
const captureInput = document.querySelector("#capture-input");
const photoInput = document.querySelector("#photo-input");
const nicknameModal = document.querySelector("#nickname-modal");
const nicknameInput = document.querySelector("#nickname-input");

let auth;
let db;
let currentUser;
let unityInstance;
let motionListenerAttached = false;
let faceImage;
let cropOffset = { x: 0, y: 0 };
let dragStart;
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
    } catch (error) {
      loading.textContent = `読み込みに失敗しました: ${errorMessage(error)}`;
    }
  };
  script.onerror = () => { loading.textContent = "ゲームの読み込みに失敗しました。"; };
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
  const [controlMode, requestIdText] = request.split("|");
  const requestId = Number(requestIdText);
  try {
    if (!db || !currentUser || !(await hasEventAccess())) throw new Error("会場QRから入場してください。");
    if ((controlMode !== "motion" && controlMode !== "touch") || !Number.isSafeInteger(requestId)) throw new Error("操作モードが正しくありません。");
    const result = await getDocs(query(scoreCollection(),
      where("controlMode", "==", controlMode),
      orderBy("score", "desc"),
      orderBy("clearedStages", "desc"),
      orderBy("elapsedMs", "asc"),
      orderBy("createdAt", "asc"),
      limit(20)));
    const records = result.docs.map(item => ({ id: item.id, ...item.data(), createdAt: item.data().createdAt?.toDate?.().toISOString() ?? "" }));
    notifyUnity("OnLeaderboardLoaded", JSON.stringify({ mode: controlMode, requestId, entries: records }));
  } catch (error) {
    notifyUnity("OnLeaderboardLoaded", JSON.stringify({ mode: controlMode, requestId, error: errorMessage(error), entries: [] }));
  }
}

const CROP_WIDTH = 256;
const CROP_HEIGHT = 320;
const INITIAL_FACE_ZOOM = 1.18;
// UV coordinates use the same bottom-left origin as FaceDeform.shader.
const FACE_LANDMARKS = Object.freeze({
  leftEye: Object.freeze({ u: 0.34, v: 0.58, halfWidth: .13 }),
  rightEye: Object.freeze({ u: 0.66, v: 0.58, halfWidth: .13 }),
  mouth: Object.freeze({ u: 0.50, v: 0.30, halfWidth: .165 })
});
const faceLandmarks = {
  leftEye: { ...FACE_LANDMARKS.leftEye },
  rightEye: { ...FACE_LANDMARKS.rightEye },
  mouth: { ...FACE_LANDMARKS.mouth }
};
const guideOffsets = {
  leftEye: { u: 0, v: 0 }, rightEye: { u: 0, v: 0 }, mouth: { u: 0, v: 0 }
};
let detectedFace = null;
let baseFaceParts = FACE_LANDMARKS;
let autoCrop = null;
let mouthWidthOverride = null;
let faceLoadVersion = 0;
let landmarkerPromise = null;
const guideSvg = document.querySelector("#face-landmark-guide");
const guideId = name => name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
const clampGuide = (value, low, high) => Math.max(low, Math.min(high, value));
function placeFaceGuides() {
  for (const [name, point] of Object.entries(faceLandmarks)) {
    const guide = document.querySelector(`#guide-${guideId(name)}`);
    guide.setAttribute("cx", String(point.u * CROP_WIDTH));
    guide.setAttribute("cy", String((1 - point.v) * CROP_HEIGHT));
    guide.setAttribute("rx", String(point.halfWidth * CROP_WIDTH));
    const touch = document.querySelector(`#touch-${guideId(name)}`);
    touch.setAttribute("cx", String(point.u * CROP_WIDTH));
    touch.setAttribute("cy", String((1 - point.v) * CROP_HEIGHT));
  }
  mouthWidthInput.value = String(faceLandmarks.mouth.halfWidth);
}
function updateFaceGuides() {
  baseFaceParts = detectedFace && faceImage
    ? projectFaceParts(detectedFace.landmarks, detectedFace.groups,
      faceImage.width, faceImage.height, faceTransform())
    : FACE_LANDMARKS;
  for (const name of ["leftEye", "rightEye", "mouth"]) {
    const base = baseFaceParts[name];
    const offset = guideOffsets[name];
    faceLandmarks[name] = { u: clampGuide(base.u + offset.u, .08, .92),
      v: clampGuide(base.v + offset.v, .15, .85), halfWidth: base.halfWidth };
  }
  faceLandmarks.mouth.halfWidth = mouthWidthOverride ?? baseFaceParts.mouth.halfWidth;
  placeFaceGuides();
}
function resetFaceGuides() {
  for (const offset of Object.values(guideOffsets)) offset.u = offset.v = 0;
  mouthWidthOverride = null;
  updateFaceGuides();
}
updateFaceGuides();
for (const name of ["leftEye", "rightEye", "mouth"]) {
  const guide = document.querySelector(`#touch-${guideId(name)}`);
  let activePointer = null;
  guide.addEventListener("pointerdown", event => {
    activePointer = event.pointerId;
    guide.setPointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  });
  guide.addEventListener("pointermove", event => {
    if (event.pointerId !== activePointer) return;
    const rect = guideSvg.getBoundingClientRect();
    const rawU = (event.clientX - rect.left) / rect.width;
    const rawV = 1 - (event.clientY - rect.top) / rect.height;
    if (name === "mouth") {
      faceLandmarks.mouth.u = clampGuide(rawU, .12, .88);
      faceLandmarks.mouth.v = clampGuide(rawV, .12, .7);
    } else {
      const midline = (baseFaceParts.leftEye.u + baseFaceParts.rightEye.u) / 2;
      const moved = moveEyeGuides(faceLandmarks, name, { u: rawU, v: rawV },
        linkedEyesInput.checked, midline);
      Object.assign(faceLandmarks.leftEye, moved.leftEye);
      Object.assign(faceLandmarks.rightEye, moved.rightEye);
    }
    for (const part of ["leftEye", "rightEye", "mouth"]) {
      guideOffsets[part].u = faceLandmarks[part].u - baseFaceParts[part].u;
      guideOffsets[part].v = faceLandmarks[part].v - baseFaceParts[part].v;
    }
    placeFaceGuides();
    event.preventDefault();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
    guide.addEventListener(type, () => { activePointer = null; });
}
mouthWidthInput.addEventListener("input", () => {
  mouthWidthOverride = Number(mouthWidthInput.value);
  faceLandmarks.mouth.halfWidth = mouthWidthOverride;
  placeFaceGuides();
});

function setFaceError(message = "") {
  faceError.textContent = message;
  faceError.hidden = !message;
}

function faceTransform() {
  const transform = cropTransform(faceImage.width, faceImage.height,
    Number(cropZoom.value), Number(cropRotation.value), cropOffset);
  cropOffset = transform.offset;
  return transform;
}

function renderCrop(context) {
  const { width, height } = context.canvas;
  context.clearRect(0, 0, width, height);
  if (!faceImage) return;
  const { radians, scale } = faceTransform();
  context.save();
  context.scale(width / CROP_WIDTH, height / CROP_HEIGHT);
  context.beginPath();
  context.ellipse(128, 160, 121, 153, 0, 0, Math.PI * 2);
  context.clip();
  context.translate(128 + cropOffset.x, 160 + cropOffset.y);
  context.rotate(radians);
  context.scale(scale, scale);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(faceImage, -faceImage.width / 2, -faceImage.height / 2);
  context.restore();
}

function drawCrop() { renderCrop(cropContext); updateFaceGuides(); }

async function loadFaceLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const { FaceLandmarker, FilesetResolver } = await import("./mediapipe/vision_bundle.mjs");
      const fileset = await FilesetResolver.forVisionTasks(
        new URL("./mediapipe/wasm", import.meta.url).href);
      const detector = await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: new URL("./mediapipe/face_landmarker.task",
          import.meta.url).href, delegate: "CPU" },
        runningMode: "IMAGE", numFaces: 3, outputFaceBlendshapes: false
      });
      const groups = {
        leftEye: indicesFromConnections(FaceLandmarker.FACE_LANDMARKS_LEFT_EYE),
        rightEye: indicesFromConnections(FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE),
        mouth: indicesFromConnections(FaceLandmarker.FACE_LANDMARKS_LIPS),
        oval: indicesFromConnections(FaceLandmarker.FACE_LANDMARKS_FACE_OVAL)
      };
      return { detector, groups };
    })().catch(error => { landmarkerPromise = null; throw error; });
  }
  return landmarkerPromise;
}

async function detectPhoto(image) {
  const { detector, groups } = await loadFaceLandmarker();
  const reduced = document.createElement("canvas");
  const factor = Math.min(1, 1024 / Math.max(image.width, image.height));
  reduced.width = Math.max(1, Math.round(image.width * factor));
  reduced.height = Math.max(1, Math.round(image.height * factor));
  reduced.getContext("2d").drawImage(image, 0, 0, reduced.width, reduced.height);
  const landmarks = largestFace(detector.detect(reduced).faceLandmarks, groups.oval);
  if (!landmarks) throw new Error("Face not found.");
  return { landmarks, groups };
}

async function loadFace(file) {
  if (!file) return;
  if (file.size > 12 * 1024 * 1024) { setFaceError("12MB以下の写真を選んでください。"); return; }
  const version = ++faceLoadVersion;
  try {
    setFaceError();
    let decoded;
    if (typeof createImageBitmap === "function") {
      try { decoded = await createImageBitmap(file); }
      catch { decoded = await loadImageElement(file); }
    } else {
      decoded = await loadImageElement(file);
    }
    if (version !== faceLoadVersion) { decoded.close?.(); return; }
    faceImage?.close?.();
    faceImage = decoded;
    detectedFace = null;
    autoCrop = null;
    cropOffset = { x: 0, y: 0 };
    resetFaceGuides();
    cropZoom.value = String(INITIAL_FACE_ZOOM);
    cropRotation.value = "0";
    faceConfirm.disabled = true;
    faceStatus.textContent = "顔を自動で調整しています…";
    drawCrop();
    await new Promise(resolve => requestAnimationFrame(resolve));
    try {
      const detection = await detectPhoto(decoded);
      if (version !== faceLoadVersion) return;
      detectedFace = detection;
      try {
        autoCrop = fitFaceToOval(detection.landmarks, detection.groups,
          decoded.width, decoded.height);
        cropZoom.value = String(Math.round(autoCrop.zoom * 100) / 100);
        cropRotation.value = String(Math.round(autoCrop.rotationDeg * 10) / 10);
        cropOffset = { ...autoCrop.offset };
        faceStatus.textContent = "自動で合わせました。必要なら写真やガイドを動かしてね。";
      } catch {
        faceStatus.textContent = "目と口は見つかりました。写真の位置は手で合わせてね。";
      }
    } catch {
      if (version !== faceLoadVersion) return;
      faceStatus.textContent = "顔を自動で見つけられませんでした。手で合わせてね。";
    }
    drawCrop();
    faceConfirm.disabled = false;
  } catch (error) { setFaceError(errorMessage(error)); }
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error("写真を開けませんでした。")); };
    image.src = url;
  });
}

function openFaceCapture() {
  faceModal.hidden = false;
  setFaceError();
  drawCrop();
}

document.querySelector("#capture-button").addEventListener("click", () => { captureInput.value = ""; captureInput.click(); });
document.querySelector("#photo-button").addEventListener("click", () => { photoInput.value = ""; photoInput.click(); });
captureInput.addEventListener("change", () => loadFace(captureInput.files?.[0]));
photoInput.addEventListener("change", () => loadFace(photoInput.files?.[0]));
cropZoom.addEventListener("input", drawCrop);
cropRotation.addEventListener("input", drawCrop);
document.querySelector("#crop-reset").addEventListener("click", () => {
  cropOffset = autoCrop ? { ...autoCrop.offset } : { x: 0, y: 0 };
  cropZoom.value = String(autoCrop ? Math.round(autoCrop.zoom * 100) / 100 : INITIAL_FACE_ZOOM);
  cropRotation.value = String(autoCrop ? Math.round(autoCrop.rotationDeg * 10) / 10 : 0);
  resetFaceGuides();
  drawCrop();
});
cropCanvas.addEventListener("pointerdown", event => { dragStart = { x: event.clientX, y: event.clientY, offsetX: cropOffset.x, offsetY: cropOffset.y }; cropCanvas.setPointerCapture(event.pointerId); });
cropCanvas.addEventListener("pointermove", event => {
  if (!dragStart) return;
  const bounds = cropCanvas.getBoundingClientRect();
  cropOffset.x = dragStart.offsetX + (event.clientX - dragStart.x) * CROP_WIDTH / bounds.width;
  cropOffset.y = dragStart.offsetY + (event.clientY - dragStart.y) * CROP_HEIGHT / bounds.height;
  drawCrop();
});
cropCanvas.addEventListener("pointerup", () => { dragStart = null; });
cropCanvas.addEventListener("pointercancel", () => { dragStart = null; });
document.querySelector("#face-cancel").addEventListener("click", () => { faceModal.hidden = true; });
faceConfirm.addEventListener("click", () => {
  if (!faceImage) return;
  // Render large and downsample so the transparent oval edge stays smooth.
  const large = document.createElement("canvas");
  large.width = CROP_WIDTH * 3;
  large.height = CROP_HEIGHT * 3;
  renderCrop(large.getContext("2d"));
  const output = document.createElement("canvas");
  output.width = CROP_WIDTH;
  output.height = CROP_HEIGHT;
  const context = output.getContext("2d");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(large, 0, 0, CROP_WIDTH, CROP_HEIGHT);
  const base64 = output.toDataURL("image/png").split(",")[1];
  faceModal.hidden = true;
  notifyUnity("OnFaceCaptured", JSON.stringify({ image: base64,
    leftEyeU: faceLandmarks.leftEye.u, leftEyeV: faceLandmarks.leftEye.v,
    rightEyeU: faceLandmarks.rightEye.u, rightEyeV: faceLandmarks.rightEye.v,
    leftEyeHalfWidth: faceLandmarks.leftEye.halfWidth,
    rightEyeHalfWidth: faceLandmarks.rightEye.halfWidth,
    mouthU: faceLandmarks.mouth.u, mouthV: faceLandmarks.mouth.v,
    mouthHalfWidth: faceLandmarks.mouth.halfWidth }));
});

window.FaceShootingBridge = { requestMotion, openFaceCapture, submitScore, loadLeaderboard, getAccessState: () => accessGranted, unityInstance: null };
startButton.addEventListener("click", async () => { await requestMotion(); loadUnity(); });
let gateCheckQueue = Promise.resolve();
function queueGateCheck() {
  gateCheckQueue = gateCheckQueue.then(checkGate, checkGate).catch(showError);
}
window.addEventListener("hashchange", queueGateCheck);
window.addEventListener("pageshow", event => { if (event.persisted) queueGateCheck(); });
queueGateCheck();
