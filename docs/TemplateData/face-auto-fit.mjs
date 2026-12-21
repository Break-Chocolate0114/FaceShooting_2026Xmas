// Geometry shared by the one-shot face detector and the photo editor.
export const CROP_WIDTH = 256;
export const CROP_HEIGHT = 320;
export const DEFAULT_MOUTH_HALF_WIDTH = .165;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function groupPoints(landmarks, indices) {
  const points = indices.map(index => landmarks[index]);
  if (!points.length || points.some(point => !point || !Number.isFinite(point.x) ||
    !Number.isFinite(point.y))) throw new Error("Face landmarks are incomplete.");
  return points;
}

function bounds(points) {
  return {
    left: Math.min(...points.map(point => point.x)),
    right: Math.max(...points.map(point => point.x)),
    top: Math.min(...points.map(point => point.y)),
    bottom: Math.max(...points.map(point => point.y))
  };
}

function center(box) {
  return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
}

export function indicesFromConnections(connections) {
  return [...new Set(connections.flatMap(({ start, end }) => [start, end]))];
}

export function cropTransform(imageWidth, imageHeight, zoom, rotationDeg, desiredOffset) {
  const radians = rotationDeg * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const reachX = Math.hypot(121 * cosine, 153 * sine);
  const reachY = Math.hypot(121 * sine, 153 * cosine);
  const baseScale = Math.max(2 * reachX / imageWidth, 2 * reachY / imageHeight);
  const scale = baseScale * zoom;
  const maxLocalX = Math.max(0, imageWidth * scale / 2 - reachX);
  const maxLocalY = Math.max(0, imageHeight * scale / 2 - reachY);
  const localX = clamp(cosine * desiredOffset.x + sine * desiredOffset.y,
    -maxLocalX, maxLocalX);
  const localY = clamp(-sine * desiredOffset.x + cosine * desiredOffset.y,
    -maxLocalY, maxLocalY);
  return { radians, cosine, sine, scale, baseScale,
    offset: { x: cosine * localX - sine * localY,
      y: sine * localX + cosine * localY } };
}

function rotatedPoint(point, imageWidth, imageHeight, cosine, sine) {
  const x = point.x * imageWidth - imageWidth / 2;
  const y = point.y * imageHeight - imageHeight / 2;
  return { x: cosine * x - sine * y, y: sine * x + cosine * y };
}

function project(point, imageWidth, imageHeight, transform) {
  const rotated = rotatedPoint(point, imageWidth, imageHeight,
    transform.cosine, transform.sine);
  return { x: CROP_WIDTH / 2 + transform.offset.x + rotated.x * transform.scale,
    y: CROP_HEIGHT / 2 + transform.offset.y + rotated.y * transform.scale };
}

export function projectFaceParts(landmarks, groups, imageWidth, imageHeight, transform) {
  const measured = name => {
    const box = bounds(groupPoints(landmarks, groups[name]).map(point =>
      project(point, imageWidth, imageHeight, transform)));
    const middle = center(box);
    return { u: middle.x / CROP_WIDTH, v: 1 - middle.y / CROP_HEIGHT,
      halfWidth: (box.right - box.left) / (2 * CROP_WIDTH) };
  };
  const eyes = [measured("leftEye"), measured("rightEye")].sort((a, b) => a.u - b.u);
  const mouth = measured("mouth");
  mouth.halfWidth = clamp(mouth.halfWidth * 1.08, .065, .25);
  for (const eye of eyes) eye.halfWidth = clamp(eye.halfWidth * 1.35, .055, .15);
  return { leftEye: eyes[0], rightEye: eyes[1], mouth };
}

export function fitFaceToOval(landmarks, groups, imageWidth, imageHeight) {
  if (imageWidth <= 0 || imageHeight <= 0) throw new Error("Invalid image dimensions.");
  const eyes = ["leftEye", "rightEye"].map(name => {
    const eye = center(bounds(groupPoints(landmarks, groups[name])));
    return { x: eye.x * imageWidth, y: eye.y * imageHeight };
  }).sort((a, b) => a.x - b.x);
  if (eyes[1].x - eyes[0].x < imageWidth * .025)
    throw new Error("The eyes are too close to fit the face reliably.");
  const angle = -Math.atan2(eyes[1].y - eyes[0].y, eyes[1].x - eyes[0].x);
  if (Math.abs(angle) > Math.PI / 4) throw new Error("The photo is tilted too far.");
  const rotationDeg = angle * 180 / Math.PI;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const oval = groupPoints(landmarks, groups.oval).map(point =>
    rotatedPoint(point, imageWidth, imageHeight, cosine, sine));
  const faceCenter = center(bounds(oval));
  const farthest = Math.max(...oval.map(point => Math.hypot(
    (point.x - faceCenter.x) / 111, (point.y - faceCenter.y) / 141)));
  if (!Number.isFinite(farthest) || farthest < .01)
    throw new Error("The face outline could not be measured.");
  const desiredScale = 1 / farthest;
  const unzoomed = cropTransform(imageWidth, imageHeight, 1, rotationDeg,
    { x: 0, y: 0 });
  const zoom = clamp(desiredScale / unzoomed.baseScale, 1, 4);
  const desiredOffset = { x: -faceCenter.x * unzoomed.baseScale * zoom,
    y: -faceCenter.y * unzoomed.baseScale * zoom };
  const transform = cropTransform(imageWidth, imageHeight, zoom, rotationDeg, desiredOffset);
  return { rotationDeg, zoom, offset: transform.offset,
    parts: projectFaceParts(landmarks, groups, imageWidth, imageHeight, transform) };
}

export function moveEyeGuides(parts, name, next, linked, midline) {
  const leftEye = { ...parts.leftEye };
  const rightEye = { ...parts.rightEye };
  const moving = name === "leftEye" ? leftEye : rightEye;
  const other = name === "leftEye" ? rightEye : leftEye;
  const vertical = clamp(next.v, .18, .82);
  moving.u = linked
    ? clamp(next.u, name === "leftEye" ? .1 : midline + .04,
      name === "leftEye" ? midline - .04 : .9)
    : clamp(next.u, name === "leftEye" ? .1 : leftEye.u + .08,
      name === "leftEye" ? rightEye.u - .08 : .9);
  moving.v = vertical;
  if (linked) {
    other.u = clamp(2 * midline - moving.u, .1, .9);
    other.v = vertical;
  }
  return { leftEye, rightEye };
}

export function largestFace(faces, ovalIndices) {
  if (!faces.length) return null;
  return faces.reduce((best, face) => {
    const box = bounds(groupPoints(face, ovalIndices));
    const area = (box.right - box.left) * (box.bottom - box.top);
    return !best || area > best.area ? { face, area } : best;
  }, null).face;
}
