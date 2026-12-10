import { expect, test } from "bun:test";
import { MemoryKv } from "../kv.ts";
import { type RateLimitedError, RateLimiter } from "./rate-limit.ts";

test("the wait doubles with each failure and stops at 15 minutes", async () => {
  let now = 1_000_000;
  const kv = new MemoryKv();
  kv.now = () => now;
  const limiter = new RateLimiter(kv, () => now);
  const keys = [RateLimiter.account("alice")];
  const wait = async () => {
    try {
      await limiter.check(keys);
      return 0;
    } catch (error) {
      return (error as RateLimitedError).retryAfterSeconds;
    }
  };
  for (let i = 0; i < 5; i++) await limiter.fail(keys);
  expect(await wait()).toBe(0);
  await limiter.fail(keys);
  expect(await wait()).toBe(1);
  await limiter.fail(keys);
  expect(await wait()).toBe(2);
  for (let i = 0; i < 40; i++) await limiter.fail(keys);
  expect(await wait()).toBe(15 * 60);
  now += 15 * 60 * 1000;
  expect(await wait()).toBe(0);
});
