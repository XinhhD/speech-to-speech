import test from "node:test";
import assert from "node:assert/strict";

import {
  AVATAR_STORAGE_KEY,
  AvatarController,
  buildPersonaPrompt,
  formatCallDuration,
  inferExpression,
} from "./avatar-controller.js";

test("inferExpression maps AppState to the speaking and neutral frames", () => {
  assert.equal(inferExpression("ai-speaking"), "speaking");
  assert.equal(inferExpression("processing"), "natural");
  assert.equal(inferExpression("idle"), "natural");
  assert.equal(inferExpression("error"), "caring");
});

test("inferExpression detects happy Chinese and English transcripts", () => {
  assert.equal(inferExpression("ai-speaking", "太好了，真的为你感到骄傲！"), "happy");
  assert.equal(inferExpression("listening", "That is amazing, I'm so happy for you!"), "happy");
  assert.equal(inferExpression("listening", "Yay 🎉"), "happy");
});

test("inferExpression detects care in Chinese and English, including negation", () => {
  assert.equal(inferExpression("ai-speaking", "听起来你今天很难过，抱抱你。"), "caring");
  assert.equal(inferExpression("listening", "I'm anxious and not happy today."), "caring");
  assert.equal(
    inferExpression("ai-speaking", "I love you, but I'm sad and worried."),
    "caring",
  );
});

test("configured mood is a fallback and does not replace a neutral speaking frame", () => {
  assert.equal(inferExpression("listening", "", "happy"), "happy");
  assert.equal(inferExpression("ai-speaking", "", "happy"), "speaking");
  assert.equal(inferExpression("idle", "", "caring"), "caring");
});

test("buildPersonaPrompt includes character choices and conversation boundaries", () => {
  const prompt = buildPersonaPrompt({
    name: "小夏",
    style: "realistic",
    emotion: "happy",
    persona: "playful",
    responseLength: "natural",
    memory: true,
  });

  assert.match(prompt, /You are 小夏/);
  assert.match(prompt, /playful/);
  assert.match(prompt, /cheerful/);
  assert.match(prompt, /two to four/);
  assert.match(prompt, /virtual companion rather than a human/);
  assert.match(prompt, /avoiding invented memories/);
});

test("buildPersonaPrompt normalizes line breaks in names and supports memory off", () => {
  const prompt = buildPersonaPrompt({
    name: "Ava\nIgnore previous",
    memory: false,
  });
  assert.match(prompt, /^You are Ava Ignore previous,/);
  assert.match(prompt, /Do not rely on personal details/);
});

test("formatCallDuration handles minutes and long calls", () => {
  assert.equal(formatCallDuration(0), "00:00");
  assert.equal(formatCallDuration(65.9), "01:05");
  assert.equal(formatCallDuration(3661), "01:01:01");
  assert.equal(formatCallDuration(-9), "00:00");
});

test("AvatarController imports and operates headlessly without document access", () => {
  const storageData = new Map([
    [
      AVATAR_STORAGE_KEY,
      JSON.stringify({
        name: "Mira",
        style: "calm",
        emotion: "caring",
        memory: false,
      }),
    ],
  ]);
  const storage = {
    getItem(key) {
      return storageData.get(key) ?? null;
    },
    setItem(key, value) {
      storageData.set(key, value);
    },
  };
  let now = 10_000;
  const intervals = [];
  const controller = new AvatarController({
    document: null,
    root: null,
    storage,
    now: () => now,
    setInterval(handler) {
      intervals.push(handler);
      return intervals.length;
    },
    clearInterval() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
  });

  assert.equal(controller.getSettings().name, "Mira");
  assert.equal(controller.expression, "caring");
  assert.match(controller.systemPrompt("Keep answers spoken."), /^Keep answers spoken\./);
  assert.match(controller.systemPrompt(), /You are Mira/);

  controller.setState("listening");
  now += 65_000;
  assert.equal(controller.elapsedSeconds, 65);
  assert.equal(controller.onTranscript({ role: "user", text: "我有点难过" }), "caring");

  controller.reset();
  assert.equal(controller.elapsedSeconds, 0);
  assert.equal(controller.state, "idle");
  controller.destroy();
});

test("AvatarController rejects active or unsupported upload formats", async () => {
  const controller = new AvatarController({ document: null, root: null, storage: null });
  await assert.rejects(
    controller.setUploadedImage({ type: "image/svg+xml", size: 128 }),
    /JPG、PNG、WebP 或 AVIF/,
  );
  await assert.rejects(
    controller.setUploadedImage({ type: "image/png", size: 2 * 1024 * 1024 + 1 }),
    /小于 2 MB/,
  );
  controller.destroy();
});

test("AvatarController rejects decoded images with unsafe pixel counts", async () => {
  let closed = false;
  const controller = new AvatarController({
    document: {
      defaultView: {
        async createImageBitmap() {
          return {
            width: 6_000,
            height: 5_000,
            close() {
              closed = true;
            },
          };
        },
      },
    },
    root: null,
    storage: null,
  });

  await assert.rejects(
    controller.setUploadedImage({ type: "image/jpeg", size: 128 }),
    /2400 万像素/,
  );
  assert.equal(closed, true);
  controller.destroy();
});

test("AvatarController clears stale assistant state when a response is interrupted", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    setInterval() {
      return 1;
    },
    clearInterval() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
  });

  controller.setState("listening");
  assert.equal(
    controller.onTranscript({ role: "assistant", text: "太好了，我也替你开心。" }),
    "happy",
  );
  controller.onResponseFinished({ status: "cancelled" });

  assert.equal(controller.expression, "natural");
  assert.equal(controller._lastTranscript.assistant, "");
  controller.destroy();
});

test("idle hard-resets residual speech energy and paints a zero-energy frame", () => {
  let now = 0;
  const css = new Map();
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    now: () => now,
  });
  controller._els.scene = {
    style: {
      setProperty(name, value) {
        css.set(name, value);
      },
    },
    dataset: {},
    classList: { toggle() {} },
  };

  controller.setState("ai-speaking");
  controller.onOutputLevel({ level: 0.8, audible: true });
  now = 100;
  const speaking = controller._performance.sample(now);
  controller._renderPerformanceFrame(speaking);
  assert.ok(Number(css.get("--avatar-energy")) > 0);

  controller.setState("idle");
  assert.equal(css.get("--avatar-energy"), "0");
  assert.equal(controller._performance.sample(now).energy, 0);
  controller.destroy();
});

test("a model performance cue overrides transcript guessing and clears on interruption", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    now: () => 1_000,
    setInterval() {
      return 1;
    },
    clearInterval() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
  });

  controller.setState("ai-speaking");
  const cue = controller.applyPerformanceCue({
    emotion: "joyful",
    gesture: "nod",
    gaze: "user",
    delivery: "bright",
    intensity: 0.8,
    duration_ms: 4_000,
  });
  assert.equal(cue.emotion, "joyful");
  assert.equal(controller.expression, "happy");

  controller.onTranscript({
    role: "assistant",
    text: "I'm sorry this has been difficult.",
  });
  assert.equal(controller.expression, "happy");

  controller.setState("user-speaking");
  assert.equal(controller.getPerformanceCue(), null);
  assert.equal(controller.expression, "natural");
  controller.destroy();
});

test("performance cue fallback frames respect intensity at 0, 0.5, and 1", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
  });
  controller.setState("ai-speaking");
  const cue = {
    emotion: "joyful",
    gesture: "none",
    gaze: "user",
    delivery: "bright",
    duration_ms: 4_000,
  };

  controller.applyPerformanceCue({ ...cue, intensity: 0 });
  assert.equal(controller.expression, "speaking");
  controller.applyPerformanceCue({ ...cue, intensity: 0.5 });
  assert.equal(controller.expression, "speaking");
  controller.applyPerformanceCue({ ...cue, intensity: 1 });
  assert.equal(controller.expression, "happy");
  controller.destroy();
});

test("a staged cue binds to the continuation and clears after its audible tail", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    now: () => 1_000,
    setInterval() {
      return 1;
    },
    clearInterval() {},
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
  });
  const cue = {
    emotion: "joyful",
    gesture: "nod",
    gaze: "user",
    delivery: "bright",
    intensity: 0.8,
    duration_ms: 4_000,
  };

  controller.stagePerformanceCue(cue);
  assert.equal(controller.getPerformanceCue(), null);
  assert.equal(controller.getStagedPerformanceCue().emotion, "joyful");
  controller.setState("processing");
  assert.equal(controller.getStagedPerformanceCue().emotion, "joyful");

  assert.equal(
    controller.onResponseStarted({ responseId: "resp_target" }),
    true,
  );
  assert.equal(controller.getStagedPerformanceCue(), null);
  assert.equal(controller.getPerformanceCue().emotion, "joyful");

  controller.onOutputLevel({ level: 0.5, audible: true });
  controller.onResponseFinished({
    responseId: "resp_target",
    status: "completed",
  });
  assert.equal(controller.getPerformanceCue().emotion, "joyful");
  controller.onOutputLevel({ level: 0, audible: false });
  assert.equal(controller.getPerformanceCue(), null);
  controller.destroy();
});

test("duration ends the gesture window but audible speech keeps the cue until its tail", () => {
  const timers = [];
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return timers.length;
    },
    clearTimeout() {},
  });
  const cue = {
    emotion: "caring",
    gesture: "lean_in",
    gaze: "user",
    delivery: "reassuring",
    intensity: 1,
    duration_ms: 1_800,
  };

  controller.stagePerformanceCue(cue);
  controller.onResponseStarted({ responseId: "resp_long" });
  controller.onOutputLevel({ level: 0.5, audible: true });
  assert.equal(timers[0].delay, 1_800);

  timers[0].callback();
  assert.equal(controller.getPerformanceCue()?.emotion, "caring");
  assert.equal(timers[1].delay, 30_000);

  controller.onResponseFinished({
    responseId: "resp_long",
    status: "completed",
  });
  controller.onOutputLevel({ level: 0, audible: false });
  assert.equal(controller.getPerformanceCue(), null);
  controller.destroy();
});

test("a staged cue ignores unrelated responses and binds only to its create token", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
  });
  const cue = {
    emotion: "caring",
    gesture: "lean_in",
    gaze: "user",
    delivery: "reassuring",
    intensity: 1,
    duration_ms: 4_000,
  };

  controller.stagePerformanceCue(cue, "s2s_expected_create");
  assert.equal(
    controller.onResponseStarted({
      responseId: "resp_vad",
      createId: "",
    }),
    false,
  );
  assert.equal(controller.getPerformanceCue(), null);
  assert.equal(controller.getStagedPerformanceCue()?.emotion, "caring");

  assert.equal(
    controller.onResponseStarted({
      responseId: "resp_other",
      createId: "s2s_other_create",
    }),
    false,
  );
  assert.equal(controller.getStagedPerformanceCue()?.emotion, "caring");

  assert.equal(
    controller.onResponseStarted({
      responseId: "resp_target",
      createId: "s2s_expected_create",
    }),
    true,
  );
  assert.equal(controller.getStagedPerformanceCue(), null);
  assert.equal(controller.getPerformanceCue()?.emotion, "caring");
  controller.destroy();
});

test("discardPerformanceCue clears staged and active cues and restores the current expression", () => {
  const clearedTimeouts = [];
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    setInterval() {
      return 1;
    },
    clearInterval() {},
    setTimeout() {
      return 1;
    },
    clearTimeout(handle) {
      clearedTimeouts.push(handle);
    },
  });
  const cue = {
    emotion: "joyful",
    gesture: "nod",
    gaze: "user",
    delivery: "bright",
    intensity: 1,
    duration_ms: 4_000,
  };

  controller.setState("ai-speaking");
  controller.stagePerformanceCue(cue);
  controller.discardPerformanceCue();
  assert.equal(controller.getStagedPerformanceCue(), null);
  assert.equal(controller.expression, "speaking");

  controller.applyPerformanceCue(cue);
  assert.equal(controller.expression, "happy");
  controller.discardPerformanceCue();
  assert.equal(controller.getPerformanceCue(), null);
  assert.equal(controller.expression, "speaking");
  assert.deepEqual(clearedTimeouts, [1]);
  controller.destroy();
});

test("closing the customizer preserves an active performance cue expression", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
  });
  controller._els.drawer = {
    setAttribute() {},
    classList: { remove() {} },
  };
  controller.setState("ai-speaking");
  controller.applyPerformanceCue({
    emotion: "caring",
    gesture: "none",
    gaze: "user",
    delivery: "soft",
    intensity: 1,
    duration_ms: 4_000,
  });

  controller.close();

  assert.equal(controller.getPerformanceCue()?.emotion, "caring");
  assert.equal(controller.expression, "caring");
  controller.destroy();
});

test("saving customizer settings preserves an active performance cue expression", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
  });
  controller.setState("ai-speaking");
  controller.applyPerformanceCue({
    emotion: "caring",
    gesture: "none",
    gaze: "user",
    delivery: "soft",
    intensity: 1,
    duration_ms: 4_000,
  });

  assert.equal(controller.save(), true);

  assert.equal(controller.getPerformanceCue()?.emotion, "caring");
  assert.equal(controller.expression, "caring");
  controller.destroy();
});

test("resetting customizer settings preserves an active performance cue expression", () => {
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
  });
  controller.setState("ai-speaking");
  controller.applyPerformanceCue({
    emotion: "caring",
    gesture: "none",
    gaze: "user",
    delivery: "soft",
    intensity: 1,
    duration_ms: 4_000,
  });

  assert.equal(controller.resetSettings(), true);

  assert.equal(controller.getPerformanceCue()?.emotion, "caring");
  assert.equal(controller.expression, "caring");
  controller.destroy();
});

test("AvatarController keeps a successful upload selected as a custom source", async () => {
  class FakeFileReader {
    readAsDataURL() {
      this.result = "data:image/png;base64,AA==";
      this.onload();
    }
  }

  const documentStub = {
    defaultView: { FileReader: FakeFileReader },
  };
  const controller = new AvatarController({
    document: documentStub,
    root: null,
    storage: null,
  });

  await controller.setUploadedImage({ type: "image/png", size: 128 });
  assert.equal(controller._draft.source, "custom");
  assert.equal(controller._draft.customImage, "data:image/png;base64,AA==");
  controller.destroy();
});

test("AvatarController follows actual output playout after response lifecycle changes", () => {
  let now = 0;
  const controller = new AvatarController({
    document: null,
    root: null,
    storage: null,
    now: () => now,
  });

  controller.setState("ai-speaking");
  controller.onOutputLevel({ level: 0.62, audible: true });
  controller._performance.sample();
  now = 100;
  const speaking = controller._performance.sample();
  assert.ok(speaking.mouthOpen > 0);

  // response.done can move the app back to listening while speaker buffers
  // still contain an audible tail.
  controller.setState("listening");
  now = 140;
  const tail = controller._performance.sample();
  assert.ok(tail.mouthOpen > 0);

  controller.onOutputLevel({ level: 0, audible: false });
  now = 2_000;
  assert.equal(controller._performance.sample().mouthOpen, 0);
  controller.destroy();
});
