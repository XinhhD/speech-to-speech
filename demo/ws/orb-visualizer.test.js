import test from "node:test";
import assert from "node:assert/strict";

import { OrbVisualiser } from "./orb-visualizer.js";

function analyser(values) {
  return {
    frequencyBinCount: 128,
    getByteFrequencyData(target) {
      target.fill(0);
      for (let i = 0; i < values.length && i < target.length; i++) {
        target[i] = values[i];
      }
    },
  };
}

function rootStub() {
  const values = new Map();
  return {
    values,
    style: {
      setProperty(key, value) {
        values.set(key, value);
      },
      removeProperty(key) {
        values.delete(key);
      },
    },
  };
}

test("visualiser exposes a throttled output level with audible hangover", () => {
  const mic = analyser([]);
  const outputValues = new Array(30).fill(180);
  const out = analyser(outputValues);
  const events = [];
  const root = rootStub();
  const visualiser = new OrbVisualiser(
    mic,
    out,
    () => true,
    (detail) => events.push(detail),
  );

  visualiser._update(root, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].audible, true);
  assert.ok(events[0].level > 0.4);

  outputValues.fill(0);
  visualiser._update(root, 40);
  assert.equal(events.at(-1).audible, true);
  visualiser._update(root, 260);
  assert.equal(events.at(-1).audible, false);
  assert.ok(Number(root.values.get("--ai-audio-level")) >= 0);
});

test("stop emits a final silent frame and clears visual properties", () => {
  const events = [];
  const root = rootStub();
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: root };
  try {
    const visualiser = new OrbVisualiser(
      analyser([]),
      analyser([]),
      () => false,
      (detail) => events.push(detail),
    );
    root.style.setProperty("--bar0", "0.5");
    root.style.setProperty("--ai-audio-level", "0.5");
    visualiser.stop();
    assert.deepEqual(events.at(-1), { level: 0, audible: false });
    assert.equal(root.values.has("--bar0"), false);
    assert.equal(root.values.has("--ai-audio-level"), false);
  } finally {
    globalThis.document = previousDocument;
  }
});
