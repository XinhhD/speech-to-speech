import test from "node:test";
import assert from "node:assert/strict";

import {
  calibratedCoverTransform,
  coverTransform,
  faceGeometry,
  portraitMotionTransform,
} from "./portrait-rig.js";

test("coverTransform matches centered cover sizing", () => {
  const landscape = coverTransform(1600, 900, 1200, 800, 0.5, 0.5);
  assert.equal(landscape.height, 800);
  assert.ok(landscape.width > 1200);
  assert.ok(landscape.x < 0);
  assert.equal(landscape.y, 0);

  const portrait = coverTransform(900, 1600, 1200, 800, 0.5, 0.28);
  assert.equal(portrait.width, 1200);
  assert.ok(portrait.height > 800);
  assert.equal(portrait.x, 0);
  assert.ok(portrait.y < 0);
});

test("faceGeometry projects a stable eye line and mouth below it", () => {
  const cover = coverTransform(1600, 900, 1600, 900);
  const face = faceGeometry(1600, 900, cover, {
    faceX: 50,
    faceY: 28,
    faceScale: 100,
  });

  assert.equal(face.pivotX, 800);
  assert.ok(face.leftEyeX < face.pivotX);
  assert.ok(face.rightEyeX > face.pivotX);
  assert.ok(Math.abs(
    (face.pivotX - face.leftEyeX) -
      (face.rightEyeX - face.pivotX),
  ) < 1e-9);
  assert.ok(face.mouthY > face.eyeY);
  assert.ok(face.mouthWidth > face.eyeWidth);
});

test("face calibration moves and scales the projected feature rig", () => {
  const cover = coverTransform(1000, 1000, 800, 800);
  const compact = faceGeometry(1000, 1000, cover, {
    faceX: 40,
    faceY: 30,
    faceScale: 70,
  });
  const large = faceGeometry(1000, 1000, cover, {
    faceX: 60,
    faceY: 45,
    faceScale: 150,
  });

  assert.ok(large.pivotX > compact.pivotX);
  assert.ok(large.eyeY > compact.eyeY);
  assert.ok(large.faceWidth > compact.faceWidth * 2);
});

test("preset eye correction supports a tilted portrait without moving the mouth", () => {
  const cover = coverTransform(1600, 900, 1600, 900);
  const level = faceGeometry(1600, 900, cover, {
    faceX: 50,
    faceY: 27,
    faceScale: 108,
  });
  const tilted = faceGeometry(1600, 900, cover, {
    faceX: 50,
    faceY: 27,
    faceScale: 108,
    eyeYShift: -0.02,
    eyeTilt: 0.04,
  });

  assert.ok(tilted.leftEyeY > tilted.rightEyeY);
  assert.ok(tilted.eyeY < level.eyeY);
  assert.equal(tilted.mouthY, level.mouthY);
});

test("calibrated cover recenters an off-axis face when a phone crops landscape", () => {
  const cover = calibratedCoverTransform(1600, 900, 390, 844, {
    faceX: 58,
    faceY: 30,
    faceScale: 100,
  });
  const projectedFaceX = cover.x + 1600 * 0.58 * cover.scale;
  assert.ok(Math.abs(projectedFaceX - 195) < 1);
  assert.ok(cover.x < 0);
});

test("portrait motion consumes lean-in as scale and forward translation", () => {
  const neutral = portraitMotionTransform(
    { breath: 0.5, energy: 0, headX: 0, headY: 0, headRoll: 0, lean: 0 },
    240,
  );
  const leaning = portraitMotionTransform(
    { breath: 0.5, energy: 0, headX: 0, headY: 0, headRoll: 0, lean: 1 },
    240,
  );

  assert.ok(leaning.scale > neutral.scale);
  assert.ok(leaning.translateY < neutral.translateY);
  assert.equal(leaning.translateX, neutral.translateX);
});

test("portrait motion produces visible head travel without exaggerated rotation", () => {
  const motion = portraitMotionTransform(
    { breath: 1, energy: 1, headX: 1, headY: -1, headRoll: 1, lean: 0 },
    240,
  );

  assert.ok(motion.scale > 1.01);
  assert.ok(motion.translateX >= 4.5);
  assert.ok(motion.translateY <= -3.3);
  assert.ok(motion.rotate > 0.02 && motion.rotate < 0.04);
});
