import test from "node:test";
import assert from "node:assert/strict";

import {
  AvatarPerformanceDriver,
  blinkCurve,
  normalizeAssistantLevel,
} from "./performance-driver.js";

test("assistant levels reject the floor and stay bounded", () => {
  assert.equal(normalizeAssistantLevel(-1), 0);
  assert.equal(normalizeAssistantLevel(0.01), 0);
  assert.ok(normalizeAssistantLevel(0.2) > 0);
  assert.equal(normalizeAssistantLevel(2), 1);
});

test("blink curve closes and reopens symmetrically", () => {
  assert.equal(blinkCurve(0), 0);
  assert.equal(blinkCurve(1), 0);
  assert.equal(blinkCurve(-1), 0);
  assert.ok(blinkCurve(0.5) > 0.99);
  assert.ok(Math.abs(blinkCurve(0.25) - blinkCurve(0.75)) < 1e-9);
});

test("speech energy opens the mouth only while the assistant is speaking", () => {
  const driver = new AvatarPerformanceDriver({ random: () => 0 });
  driver.setState("ai-speaking");
  driver.setAudioLevel(0.65, true);
  driver.sample(0);
  const speaking = driver.sample(90);
  assert.ok(speaking.energy > 0.5);
  assert.ok(speaking.mouthOpen > 0.2);

  driver.setState("listening");
  driver.setAudioLevel(0, false);
  const released = driver.sample(500);
  assert.ok(released.energy < speaking.energy);
  const quiet = driver.sample(2_000);
  assert.equal(quiet.energy, 0);
  assert.equal(quiet.mouthOpen, 0);
});

test("emotion changes performance without changing the audio contract", () => {
  const driver = new AvatarPerformanceDriver({ random: () => 0.5 });
  driver.setMotion(0.8);
  driver.setState("ai-speaking");
  driver.setAudioLevel(0.4, true);
  driver.setExpression("happy");
  const happy = driver.sample(1_000);
  driver.setExpression("caring");
  const caring = driver.sample(1_016);

  assert.ok(happy.smile > caring.smile);
  assert.equal(happy.care, 0);
  assert.equal(caring.care, 1);
  assert.ok(happy.mouthWide > caring.mouthWide);
});

test("reduced motion keeps lip sync but removes ambient head, gaze, and blink motion", () => {
  const driver = new AvatarPerformanceDriver({ random: () => 0 });
  driver.setReducedMotion(true);
  driver.setState("ai-speaking");
  driver.setAudioLevel(0.6, true);
  driver.sample(0);
  const frame = driver.sample(100);

  assert.ok(frame.mouthOpen > 0);
  assert.equal(frame.blink, 0);
  assert.equal(frame.gazeX, 0);
  assert.equal(frame.gazeY, 0);
  assert.equal(frame.headX, 0);
  assert.equal(frame.headY, 0);
  assert.equal(frame.headRoll, 0);
});

test("a bounded gesture ends while its emotional cue remains until cleared", () => {
  let now = 0;
  const driver = new AvatarPerformanceDriver({ now: () => now, seed: 7 });
  driver.setState("ai-speaking");
  driver.applyCue({
    emotion: "joyful",
    gesture: "nod",
    gaze: "away_right",
    delivery: "bright",
    intensity: 1,
    durationMs: 1_000,
  });

  now = 250;
  const active = driver.sample();
  assert.equal(active.cueActive, true);
  assert.ok(active.smile > 0.85);
  assert.ok(active.gazeX > 0.35);
  assert.ok(Math.abs(active.headY) > 0.2);

  now = 1_001;
  const held = driver.sample();
  assert.equal(held.cueActive, true);
  assert.ok(held.gazeX > 0.35);
  assert.ok(Math.abs(held.headY) < Math.abs(active.headY));

  driver.clearCue();
  const cleared = driver.sample();
  assert.equal(cleared.cueActive, false);
  assert.ok(cleared.gazeX < held.gazeX);
});

test("joyful cue intensity blends emotion from the baseline at 0, 0.5, and 1", () => {
  const sampleAt = (intensity) => {
    const driver = new AvatarPerformanceDriver({ now: () => 250, seed: 7 });
    driver.setExpression("natural");
    driver.applyCue({
      emotion: "joyful",
      gesture: "none",
      gaze: "user",
      delivery: "bright",
      intensity,
      durationMs: 1_000,
    });
    return driver.sample();
  };

  const subtle = sampleAt(0);
  const medium = sampleAt(0.5);
  const full = sampleAt(1);

  assert.equal(subtle.smile, 0.14);
  assert.equal(full.smile, 0.97);
  assert.ok(Math.abs(medium.smile - (subtle.smile + full.smile) / 2) < 0.0001);
});

test("caring cue intensity blends care from the baseline at 0, 0.5, and 1", () => {
  const sampleAt = (intensity) => {
    const driver = new AvatarPerformanceDriver({ now: () => 250, seed: 7 });
    driver.setExpression("natural");
    driver.applyCue({
      emotion: "caring",
      gesture: "none",
      gaze: "user",
      delivery: "soft",
      intensity,
      durationMs: 1_000,
    });
    return driver.sample();
  };

  const subtle = sampleAt(0);
  const medium = sampleAt(0.5);
  const full = sampleAt(1);

  assert.equal(subtle.care, 0);
  assert.equal(full.care, 0.86);
  assert.ok(Math.abs(medium.care - (subtle.care + full.care) / 2) < 0.0001);
});

test("directed gaze interpolates from ambient motion at intensity 0, 0.5, and 1", () => {
  const sampleAt = (intensity = null) => {
    const driver = new AvatarPerformanceDriver({ now: () => 250, seed: 7 });
    driver.setState("ai-speaking");
    if (intensity !== null) {
      driver.applyCue({
        emotion: "neutral",
        gesture: "none",
        gaze: "away_right",
        delivery: "natural",
        intensity,
        durationMs: 1_000,
      });
    }
    return driver.sample();
  };

  const ambient = sampleAt();
  const zero = sampleAt(0);
  const mid = sampleAt(0.5);
  const full = sampleAt(1);

  assert.equal(zero.gazeX, ambient.gazeX);
  assert.equal(zero.gazeY, ambient.gazeY);
  assert.ok(mid.gazeX > zero.gazeX);
  assert.ok(mid.gazeX < full.gazeX);
  assert.equal(full.gazeX, 0.68);
});
