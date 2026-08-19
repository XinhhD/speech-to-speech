// @ts-check

/**
 * Lightweight single-portrait puppeteer.
 *
 * This is intentionally a local Canvas 2D renderer rather than a hosted
 * talking-head service: an uploaded image never leaves the browser. It keeps
 * the original portrait as the source of every patch, then applies restrained
 * head motion, eye crops, a blink cover and an audio-shaped mouth opening.
 * Face placement is user-adjustable because browser-native face detection is
 * not consistently available across Chrome, Safari and Firefox.
 */

/**
 * @typedef PortraitCalibration
 * @property {number} faceX Eye-line midpoint in source-image percent.
 * @property {number} faceY Eye-line midpoint in source-image percent.
 * @property {number} faceScale Relative facial feature size, percent.
 * @property {number} [eyeYShift] Eye-line vertical correction in face widths.
 * @property {number} [eyeTilt] Viewer-left/right eye height delta in face widths.
 */

/**
 * @typedef {import("./performance-driver.js").AvatarPerformanceFrame} AvatarPerformanceFrame
 */

/**
 * Match CSS `object-fit: cover` plus percentage `object-position`.
 *
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @param {number} viewWidth
 * @param {number} viewHeight
 * @param {number} [positionX]
 * @param {number} [positionY]
 */
export function coverTransform(
  imageWidth,
  imageHeight,
  viewWidth,
  viewHeight,
  positionX = 0.5,
  positionY = 0.28,
) {
  const iw = Math.max(1, Number(imageWidth) || 1);
  const ih = Math.max(1, Number(imageHeight) || 1);
  const vw = Math.max(1, Number(viewWidth) || 1);
  const vh = Math.max(1, Number(viewHeight) || 1);
  const scale = Math.max(vw / iw, vh / ih);
  const width = iw * scale;
  const height = ih * scale;
  return {
    x: (vw - width) * clamp(positionX, 0, 1),
    y: (vh - height) * clamp(positionY, 0, 1),
    width,
    height,
    scale,
  };
}

/**
 * Keep the calibrated face near the visual center when `cover` crops a large
 * part of the source (notably a landscape photo on a phone). On axes that are
 * not cropped, the face coordinates still move normally for guide alignment.
 *
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @param {number} viewWidth
 * @param {number} viewHeight
 * @param {Partial<PortraitCalibration>} calibration
 */
export function calibratedCoverTransform(
  imageWidth,
  imageHeight,
  viewWidth,
  viewHeight,
  calibration = {},
) {
  const sizing = coverTransform(
    imageWidth,
    imageHeight,
    viewWidth,
    viewHeight,
    0.5,
    0.28,
  );
  const faceX = clamp((Number(calibration.faceX) || 50) / 100, 0.05, 0.95);
  const faceY = clamp((Number(calibration.faceY) || 28) / 100, 0.05, 0.9);
  const overflowX = viewWidth - sizing.width;
  const overflowY = viewHeight - sizing.height;
  const positionX =
    Math.abs(overflowX) < 0.5
      ? 0.5
      : clamp(
          (viewWidth * 0.5 - imageWidth * faceX * sizing.scale) / overflowX,
          0,
          1,
        );
  const positionY =
    Math.abs(overflowY) < 0.5
      ? 0.28
      : clamp(
          (viewHeight * 0.34 - imageHeight * faceY * sizing.scale) / overflowY,
          0,
          1,
        );
  return coverTransform(
    imageWidth,
    imageHeight,
    viewWidth,
    viewHeight,
    positionX,
    positionY,
  );
}

/**
 * Project the calibrated facial features from source-image space to the scene.
 *
 * @param {number} imageWidth
 * @param {number} imageHeight
 * @param {ReturnType<typeof coverTransform>} cover
 * @param {Partial<PortraitCalibration>} calibration
 */
export function faceGeometry(imageWidth, imageHeight, cover, calibration = {}) {
  const faceX = clamp((Number(calibration.faceX) || 50) / 100, 0.05, 0.95);
  const faceY = clamp((Number(calibration.faceY) || 28) / 100, 0.05, 0.9);
  const relativeScale = clamp(
    (Number(calibration.faceScale) || 100) / 100,
    0.45,
    2.2,
  );
  const sourceFaceWidth =
    Math.min(Math.max(1, imageWidth), Math.max(1, imageHeight)) *
    0.24 *
    relativeScale;
  const sourceEyeY = imageHeight * faceY;
  const sourceCenterX = imageWidth * faceX;
  const projectX = (value) => cover.x + value * cover.scale;
  const projectY = (value) => cover.y + value * cover.scale;
  const faceWidth = sourceFaceWidth * cover.scale;
  const eyeOffset = faceWidth * 0.245;
  const eyeYShift = clamp(Number(calibration.eyeYShift) || 0, -0.2, 0.2);
  const eyeTilt = clamp(Number(calibration.eyeTilt) || 0, -0.15, 0.15);
  const eyeY = projectY(sourceEyeY) + faceWidth * eyeYShift;

  return {
    pivotX: projectX(sourceCenterX),
    pivotY: projectY(sourceEyeY) + faceWidth * 0.22,
    faceWidth,
    eyeY,
    leftEyeY: eyeY + faceWidth * eyeTilt,
    rightEyeY: eyeY - faceWidth * eyeTilt,
    eyeWidth: faceWidth * 0.22,
    eyeHeight: faceWidth * 0.1,
    leftEyeX: projectX(sourceCenterX) - eyeOffset,
    rightEyeX: projectX(sourceCenterX) + eyeOffset,
    mouthX: projectX(sourceCenterX),
    mouthY: projectY(sourceEyeY) + faceWidth * 0.41,
    mouthWidth: faceWidth * 0.38,
    mouthHeight: faceWidth * 0.155,
  };
}

/**
 * Convert the provider-neutral performance frame into one portrait transform.
 * Keeping this pure makes every renderer consume lean-in consistently.
 *
 * @param {Pick<AvatarPerformanceFrame, "breath" | "energy" | "headX" | "headY" | "headRoll" | "lean">} frame
 * @param {number} faceWidth
 */
export function portraitMotionTransform(frame, faceWidth) {
  const width = Math.max(1, Number(faceWidth) || 1);
  const lean = clamp(Number(frame.lean) || 0, 0, 1);
  return {
    scale:
      1 +
      clamp(Number(frame.breath) || 0, 0, 1) * 0.0045 +
      clamp(Number(frame.energy) || 0, 0, 1) * 0.0065 +
      lean * 0.016,
    translateX: clamp(Number(frame.headX) || 0, -1, 1) * width * 0.02,
    translateY:
      clamp(Number(frame.headY) || 0, -1, 1) * width * 0.014 -
      lean * width * 0.016,
    rotate: clamp(Number(frame.headRoll) || 0, -1, 1) * 0.026,
  };
}

export class PortraitRig {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   onReady?: (ready: boolean) => void;
   *   imageFactory?: () => HTMLImageElement;
   *   maxPixels?: number;
   * }} [options]
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.context = canvas?.getContext?.("2d", {
      alpha: false,
      desynchronized: true,
    }) || null;
    this._onReady =
      typeof options.onReady === "function" ? options.onReady : null;
    this._imageFactory =
      options.imageFactory ||
      (() => new Image());
    this._maxPixels = Math.max(320_000, Number(options.maxPixels) || 1_800_000);
    /** @type {HTMLImageElement | null} */
    this._image = null;
    this._source = "";
    this._ready = false;
    /** @type {PortraitCalibration} */
    this._calibration = {
      faceX: 50,
      faceY: 28,
      faceScale: 100,
      eyeYShift: 0,
      eyeTilt: 0,
    };
    this._showGuides = false;
  }

  get ready() {
    return this._ready;
  }

  /** @param {string} source */
  setSource(source) {
    const next = typeof source === "string" ? source : "";
    if (next === this._source) return;
    this._source = next;
    this._setReady(false);
    this._image = null;
    if (!next) {
      this.clear();
      return;
    }

    const image = this._imageFactory();
    this._image = image;
    image.decoding = "async";
    image.onload = () => {
      if (this._image !== image || this._source !== next) return;
      this._setReady(
        Number(image.naturalWidth) > 0 && Number(image.naturalHeight) > 0,
      );
    };
    image.onerror = () => {
      if (this._image === image) this._setReady(false);
    };
    image.src = next;
    if (image.complete && image.naturalWidth > 0) this._setReady(true);
  }

  /** @param {Partial<PortraitCalibration>} calibration */
  setCalibration(calibration) {
    this._calibration = {
      faceX: clamp(Number(calibration.faceX) || 50, 5, 95),
      faceY: clamp(Number(calibration.faceY) || 28, 5, 90),
      faceScale: clamp(Number(calibration.faceScale) || 100, 45, 220),
      eyeYShift: clamp(Number(calibration.eyeYShift) || 0, -0.2, 0.2),
      eyeTilt: clamp(Number(calibration.eyeTilt) || 0, -0.15, 0.15),
    };
  }

  /** @param {boolean} show */
  setGuides(show) {
    this._showGuides = Boolean(show);
  }

  /**
   * @param {AvatarPerformanceFrame} frame
   * @returns {boolean} Whether a portrait frame was rendered.
   */
  render(frame) {
    const image = this._image;
    const context = this.context;
    if (
      !this._ready ||
      !image ||
      !context ||
      !image.naturalWidth ||
      !image.naturalHeight
    ) {
      return false;
    }

    const cssWidth = Math.max(1, this.canvas.clientWidth || this.canvas.width || 1);
    const cssHeight = Math.max(1, this.canvas.clientHeight || this.canvas.height || 1);
    const ambientDpr =
      typeof globalThis.devicePixelRatio === "number"
        ? globalThis.devicePixelRatio
        : 1;
    const pixelRatio = Math.min(
      Math.max(0.5, ambientDpr),
      Math.sqrt(this._maxPixels / (cssWidth * cssHeight)),
    );
    const renderWidth = Math.max(1, Math.round(cssWidth * pixelRatio));
    const renderHeight = Math.max(1, Math.round(cssHeight * pixelRatio));
    if (this.canvas.width !== renderWidth || this.canvas.height !== renderHeight) {
      this.canvas.width = renderWidth;
      this.canvas.height = renderHeight;
    }

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, cssWidth, cssHeight);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";

    const cover = calibratedCoverTransform(
      image.naturalWidth,
      image.naturalHeight,
      cssWidth,
      cssHeight,
      this._calibration,
    );
    const face = faceGeometry(
      image.naturalWidth,
      image.naturalHeight,
      cover,
      this._calibration,
    );
    const motion = portraitMotionTransform(frame, face.faceWidth);

    context.save();
    context.translate(
      face.pivotX + motion.translateX,
      face.pivotY + motion.translateY,
    );
    context.rotate(motion.rotate);
    context.scale(motion.scale, motion.scale);
    context.translate(-face.pivotX, -face.pivotY);

    this._drawImage(context, image, cover);
    this._drawEye(
      context,
      image,
      cover,
      face.leftEyeX,
      face.leftEyeY,
      face,
      frame,
    );
    this._drawEye(
      context,
      image,
      cover,
      face.rightEyeX,
      face.rightEyeY,
      face,
      frame,
    );
    this._drawMouth(context, image, cover, face, frame);
    if (this._showGuides) this._drawGuides(context, face);
    context.restore();
    return true;
  }

  clear() {
    const context = this.context;
    if (!context) return;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  destroy() {
    this._source = "";
    this._image = null;
    this._setReady(false);
    this.clear();
  }

  /** @param {CanvasRenderingContext2D} context @param {HTMLImageElement} image @param {ReturnType<typeof coverTransform>} cover */
  _drawImage(context, image, cover) {
    context.drawImage(image, cover.x, cover.y, cover.width, cover.height);
  }

  /**
   * @param {CanvasRenderingContext2D} context
   * @param {HTMLImageElement} image
   * @param {ReturnType<typeof coverTransform>} cover
   * @param {number} x
   * @param {number} y
   * @param {ReturnType<typeof faceGeometry>} face
   * @param {AvatarPerformanceFrame} frame
   */
  _drawEye(context, image, cover, x, y, face, frame) {
    const width = face.eyeWidth;
    const height = face.eyeHeight;
    const gazeX = frame.gazeX * width * 0.055;
    const gazeY = frame.gazeY * height * 0.07;

    if (Math.abs(gazeX) + Math.abs(gazeY) > 0.05) {
      context.save();
      ellipsePath(context, x, y, width * 0.52, height * 0.62);
      context.clip();
      drawCoverPatch(
        context,
        image,
        cover,
        x - width * 0.55,
        y - height * 0.68,
        width * 1.1,
        height * 1.36,
        gazeX,
        gazeY,
      );
      context.restore();
    }

    if (frame.blink > 0.01) {
      context.save();
      ellipsePath(context, x, y, width * 0.54, height * 0.66);
      context.clip();
      context.globalAlpha = clamp(0.18 + frame.blink * 0.9, 0, 1);
      // Sliding the exact portrait down samples the skin immediately above the
      // eye into the eye-shaped crop, producing a texture-matched eyelid.
      drawCoverPatch(
        context,
        image,
        cover,
        x - width * 0.57,
        y - height * 0.7,
        width * 1.14,
        height * 1.4,
        0,
        height * 0.72 * frame.blink,
      );
      if (frame.blink > 0.58) {
        context.globalAlpha = (frame.blink - 0.58) * 0.46;
        context.strokeStyle = "rgba(42, 24, 30, 0.72)";
        context.lineWidth = Math.max(0.65, height * 0.045);
        context.beginPath();
        context.moveTo(x - width * 0.34, y + height * 0.03);
        context.quadraticCurveTo(
          x,
          y + height * 0.17,
          x + width * 0.34,
          y + height * 0.02,
        );
        context.stroke();
      }
      context.restore();
    }
  }

  /**
   * @param {CanvasRenderingContext2D} context
   * @param {HTMLImageElement} image
   * @param {ReturnType<typeof coverTransform>} cover
   * @param {ReturnType<typeof faceGeometry>} face
   * @param {AvatarPerformanceFrame} frame
   */
  _drawMouth(context, image, cover, face, frame) {
    const open = frame.mouthOpen;
    if (open < 0.008) return;

    const width = face.mouthWidth * (0.9 + frame.mouthWide * 0.2);
    const height = face.mouthHeight * (1 + open * 0.28);
    const gap = face.mouthHeight * (0.025 + open * 0.5);
    const x = face.mouthX;
    const y = face.mouthY - frame.smile * face.mouthHeight * 0.025;

    context.save();
    ellipsePath(context, x, y, width * 0.56, height * 0.62);
    context.clip();

    const gradient = context.createRadialGradient(
      x,
      y,
      0,
      x,
      y,
      Math.max(1, width * 0.3),
    );
    gradient.addColorStop(0, `rgba(22, 7, 12, ${0.34 + open * 0.24})`);
    gradient.addColorStop(0.64, `rgba(58, 18, 30, ${0.2 + open * 0.18})`);
    gradient.addColorStop(1, "rgba(92, 38, 49, 0)");
    context.fillStyle = gradient;
    context.filter = "blur(0.45px)";
    context.beginPath();
    context.ellipse(
      x,
      y + gap * 0.08,
      width * (0.16 + frame.mouthWide * 0.035),
      Math.max(0.4, gap * 0.4),
      0,
      0,
      Math.PI * 2,
    );
    context.fill();
    context.filter = "none";
    context.restore();
  }

  /** @param {CanvasRenderingContext2D} context @param {ReturnType<typeof faceGeometry>} face */
  _drawGuides(context, face) {
    context.save();
    context.setLineDash([5, 5]);
    context.strokeStyle = "rgba(236, 188, 247, 0.9)";
    context.lineWidth = 1.2;
    for (const [x, y] of [
      [face.leftEyeX, face.leftEyeY],
      [face.rightEyeX, face.rightEyeY],
    ]) {
      ellipsePath(
        context,
        x,
        y,
        face.eyeWidth * 0.58,
        face.eyeHeight * 0.75,
      );
      context.stroke();
    }
    ellipsePath(
      context,
      face.mouthX,
      face.mouthY,
      face.mouthWidth * 0.58,
      face.mouthHeight * 0.75,
    );
    context.stroke();
    context.restore();
  }

  /** @param {boolean} ready */
  _setReady(ready) {
    const changed = this._ready !== ready;
    this._ready = ready;
    if (changed) this._onReady?.(ready);
  }
}

/**
 * @param {CanvasRenderingContext2D} context
 * @param {number} x
 * @param {number} y
 * @param {number} radiusX
 * @param {number} radiusY
 */
function ellipsePath(context, x, y, radiusX, radiusY) {
  context.beginPath();
  context.ellipse(
    x,
    y,
    Math.max(0.1, radiusX),
    Math.max(0.1, radiusY),
    0,
    0,
    Math.PI * 2,
  );
}

/**
 * Draw only a small patch from a `cover`-fitted image. Canvas clipping alone
 * does not guarantee that a browser avoids scaling the complete source image;
 * explicit source rectangles keep every eye/lip update cheap.
 *
 * @param {CanvasRenderingContext2D} context
 * @param {HTMLImageElement} image
 * @param {ReturnType<typeof coverTransform>} cover
 * @param {number} x
 * @param {number} y
 * @param {number} width
 * @param {number} height
 * @param {number} [shiftX]
 * @param {number} [shiftY]
 */
function drawCoverPatch(
  context,
  image,
  cover,
  x,
  y,
  width,
  height,
  shiftX = 0,
  shiftY = 0,
) {
  const scale = Math.max(0.0001, cover.scale);
  const sourceX = (x - cover.x - shiftX) / scale;
  const sourceY = (y - cover.y - shiftY) / scale;
  context.drawImage(
    image,
    sourceX,
    sourceY,
    width / scale,
    height / scale,
    x,
    y,
    width,
    height,
  );
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
