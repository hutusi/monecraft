import { expect, test } from "bun:test";
import { createTrafficMeter } from "./trafficMeter";

test("rates are the average of the last full window, each way", () => {
  const meter = createTrafficMeter();
  meter.roll(1000);
  meter.received(4096);
  meter.sent(1024);
  meter.roll(2999);
  expect(meter.rates()).toEqual({ inKBps: 0, outKBps: 0 }); // the first window isn't full yet
  meter.roll(3000);
  expect(meter.rates()).toEqual({ inKBps: 2, outKBps: 0.5 });
  meter.roll(5000); // a quiet window
  expect(meter.rates()).toEqual({ inKBps: 0, outKBps: 0 });
});
